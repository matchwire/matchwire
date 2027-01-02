import {
  ASSESSMENT_GAP_SECTIONS,
  type AssessmentGapKind,
  assessmentGapStands,
  type CandidateProfile,
  type CandidateSuggestion,
  candidateProfileSchema,
  candidateSuggestionSchema,
  emptyAskableSections,
  SUGGESTED_ASSESSMENT_GAP_KINDS,
  SUGGESTION_RULE_KEYS,
  type SuggestedAssessmentGapKind,
  type SuggestionAnswerKind,
  suggestionAnswerKindSchema,
  type SuggestionRuleKey,
  suggestionRuleKeySchema,
  TERMINAL_CANDIDACY_STATES,
  unansweredFactRef,
  unansweredOf,
  type UnansweredQuestionSectionId,
  type UnansweredRequirementAxis,
  type UnansweredRequirementFact,
  unansweredRequirementStands,
} from "@matchwire/schema";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { personTokenInTx } from "./person-token";
import { listCandidateJobAssessmentsForPerson } from "./candidate-job-assessments";
// The asked-fact read is a LEAF on purpose: it folds the person's pass through
// `interest-events.ts` and `conversation-triage.ts`, never through `interests.ts` or the inbox. Since
// `saveCandidateProfile` calls into this module, importing either would close a cycle
// notifications.ts → candidate-profile.ts → here → interests.ts → notification-channels.ts; the
// core channel list there is built on its first call, never at the top of the module,
// so the cycle would no longer hand a fire point `undefined` where `inAppChannel` belongs — but
// the reach it drags in is still a read model's whole write layer, so the leaf stays.
import { listStandingConversationAskedFacts } from "./conversation-asked-facts";
import { jobRecruitingSql } from "./job-recruitment";
import { CANDIDATE_VIEWER } from "./person-record-visibility";
import { listWithdrawnSelections } from "./renewed-interest";
import {
  candidacies,
  candidateRefusals,
  jobs,
  persons,
  requisitions,
  type SuggestionDismissal,
  suggestionDismissals,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * "Requests for you" is the deterministic suggestion engine.
 *
 * Suggestions are evaluated at read time and never stored: {@link listCandidateSuggestions} re-derives every
 * standing suggestion from the existing spines on every read — one per fact, uncapped, because each is one
 * `fact` decision in the person's queue. The ONLY thing persisted is the answer row
 * (`suggestion_dismissals`): the person's own `none` / `later` through {@link dismissSuggestion}, and the
 * coordinator's `written` record that the fact was written through {@link recordWrittenFacts} — the profile
 * save's one path, which the seat's inline line rides too. Both writers live in THIS module — the table's
 * owner in `CHOKE_WRITE_PROTECTION` (ADR-0101) — and nothing else writes the table.
 *
 * Rule discipline:
 * - Rule selection NEVER calls an LLM — deterministic and explainable.
 * - A rule that cannot name its source event returns nothing (silence over a sourceless nudge) — e.g.
 *   `skills_empty` stays silent while no assessment recorded the empty slot.
 * - Every card is ONE fact the person can add: the empty skills section, the unset desired
 *   salary, a listed skill's missing level, an empty section a posting requires, an empty section whose
 *   fact a company asked for in a chat the person has not replied to — `SUGGESTION_RULE_KEYS`. The
 *   card's key is the fact's own identifier, so however many postings record it or companies ask for it
 *   there is one card, a `none` answer holds for the fact, and writing the fact settles the card at
 *   read time. A named required skill the person never listed is not a fact they can add and is never
 *   asked for.
 * - ONE SECTION, ONE CARD: a section's key is its id whatever raised it. While a company's ask stands,
 *   the card wears the ask's face (`question_unanswered` — who asked is the more useful thing to know);
 *   once the person replied, the same key goes back to the posting's face if a posting still stands
 *   behind it. `none` and `later` answer the SECTION, so they hold across both faces and across
 *   every company that asks next (ADR-0160: `none` is permanent).
 * - Every suggestion asks for a fact: no duplicate pending-decision suggestion, no
 *   unsupported "let's improve the rate" nudge, and no standing redraft offer — a request stands only
 *   on a citable fact of a problem, which the removed `rewrite_entry` rule never had (ADR-0160). The
 *   activity restart rule went the same way: a mobility restart after a 30-day-old save was a threshold, not a
 *   fact of a problem — nobody could say why 30. So did the post-decline rule: a declined
 *   candidacy never recorded WHICH section went unanswered, and the person is not shown the decline
 *   (ADR-0137), so its reason sentence asserted a fact nobody had. And the post-registration rule, which asked
 *   for the first unmet section of anyone who had completed onboarding: a card whose existence was an
 *   acceptance criterion, exactly what ADR-0160 rule 3 forbids. A finished profile's empty request
 *   section is the designed quiet.
 *
 * Disclosure: the PERSON is the whole key — the rules read this person's own rows with every employer
 * (ADR-0070). A missing person yields `[]` with no existence oracle (`personTokenInTx`).
 */

/** "Later" snoozes the fact for this long. */
export const SUGGESTION_SNOOZE_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

/** How many of a person's newest assessments are consulted for an empty material slot. */
const ASSESSMENT_GAP_SCAN_LIMIT = 10;

export interface ListCandidateSuggestionsInput {
  /** The person whose suggestions these are (`persons.id` — the session person). */
  personId: string;
  /** Injectable clock for tests (defaults to now). */
  now?: Date;
}

/** Which fact one served gap slot is. */
const GAP_RULE_KEYS: Record<SuggestedAssessmentGapKind, SuggestionRuleKey> = {
  skills: "skills_empty",
  salary_desire: "desired_salary_empty",
};

/** Which fact one unanswered requirement record is. */
const UNANSWERED_REQUIREMENT_RULE_KEYS: Record<UnansweredRequirementAxis, SuggestionRuleKey> = {
  skill_proficiency: "skill_proficiency_missing",
  language: "languages_empty",
  education: "education_empty",
  certification: "certificates_empty",
};

/** The serve order is the fact vocabulary's own order; within one kind, the newest recording first. */
const byPriority = (a: CandidateSuggestion, b: CandidateSuggestion): number =>
  SUGGESTION_RULE_KEYS.indexOf(a.ruleKey) - SUGGESTION_RULE_KEYS.indexOf(b.ruleKey) ||
  b.sourceEvent.occurredAt.getTime() - a.sourceEvent.occurredAt.getTime();

/** One fact folded over the scanned assessments: its newest recording and every live posting that recorded it. */
interface FactSeat<R = UnansweredRequirementFact> {
  record: R;
  occurredAt: Date;
  jobId: string;
  jobIds: Set<string>;
}

const isSuggestedGap = (gap: AssessmentGapKind): gap is SuggestedAssessmentGapKind =>
  (SUGGESTED_ASSESSMENT_GAP_KINDS as readonly AssessmentGapKind[]).includes(gap);

/**
 * The suggestion read derives one card per standing fact, in the vocabulary's priority order, drops
 * dismissed facts, and returns them all — a hidden third fact would be a decision the queue never counts.
 */
export async function listCandidateSuggestions(
  db: AnyDb,
  input: ListCandidateSuggestionsInput,
): Promise<CandidateSuggestion[]> {
  const now = input.now ?? new Date();

  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, input.personId);
    if (personToken === null) return [];

    // Read answers sequentially on the transaction connection. A limit could discard an
    // older `none` answer and cause a dismissed suggestion to reappear.
    const dismissalRows = await tx
      .select()
      .from(suggestionDismissals)
      .where(eq(suggestionDismissals.personId, input.personId))
      .orderBy(asc(suggestionDismissals.dismissedAt), asc(suggestionDismissals.id));

    // The CURRENT profile — the read-time half of "honoring a request settles it" (ADR-0160): a fact
    // the person wrote since the nightly run recorded it serves nothing, without waiting for the
    // pair's digest to move. The same one-row read `frame-consultation.ts` makes.
    const [personRow] = await tx
      .select({ resume: persons.resume })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (personRow === undefined) return [];
    const profile = candidateProfileSchema.parse(personRow.resume);

    // The latest row per sourceRef decides — `none` is permanent for that fact, `later`
    // snoozes that fact for the same 7 days; the other facts stay servable meanwhile. Rows keyed on a
    // shape no live fact spells (a retired rule's, an older key grammar's) match nothing and are dead
    // data. There is no rule-level fold any more: every card is one fact, so a rule-level latest-wins
    // would let a second fact's `none` push the first fact's out and resurface it (the ADR-0160 loop).
    // A `written` row is the coordinator's record that the fact was written, not an
    // answer: it is TRANSPARENT to this fold. It never hides a fact — the section's own emptiness
    // decides, so a fact written and then blanked again stands anew — and it never displaces the
    // answer underneath it either. Folding it in as the latest row would do exactly that: a
    // person who answered `none` and later wrote the fact anyway would lose the permanence of
    // their own answer the moment they blanked the section again, which is the ADR-0160 loop this
    // fold exists to prevent (`none` is permanent, unchanged here).
    const latestBySourceRef = latestAnswerBySourceRef(dismissalRows);
    const factSuppressed = (sourceRef: string): boolean => {
      const dismissal = latestBySourceRef.get(sourceRef);
      if (dismissal === undefined) return false;
      if (dismissal.kind === "later") {
        return now.getTime() < dismissal.dismissedAt.getTime() + SUGGESTION_SNOOZE_DAYS * DAY_MS;
      }
      return true;
    };

    const facts = await deriveStandingFacts(tx, {
      personId: input.personId,
      profile,
      suppressed: factSuppressed,
    });
    return facts
      .map((fact) => fact.suggestion)
      .sort(byPriority)
      .map((fact) => candidateSuggestionSchema.parse(fact));
  });
}

/**
 * THE answer fold, shared by the read and by {@link listPermanentlyDeclinedFactRefs}: the person's LATEST
 * answer per fact (`sourceRef`), over rows in (dismissed_at, id) order. A `written` row is the coordinator's
 * record, not an answer — it is transparent here, so it never displaces the answer under it.
 */
function latestAnswerBySourceRef<Row extends { sourceRef: string; kind: string }>(
  rows: readonly Row[],
): Map<string, Row> {
  const latest = new Map<string, Row>(
    rows.filter((row) => row.kind !== "written").map((row) => [row.sourceRef, row]),
  );
  return latest;
}

const terminalStates: ReadonlySet<string> = new Set(TERMINAL_CANDIDACY_STATES);

/** One derived fact: the card, and whether it still stands against a given profile (the writer of `written` re-checks it). */
interface DerivedFact {
  suggestion: CandidateSuggestion;
  /** A fact stands while its section is still empty / its level unwritten. */
  standsIn: (profile: CandidateProfile) => boolean;
}

/**
 * The derivation's core, shared by the read and by the writer of `written`: the assessments
 * scanned, the live sources, the two folds — against the profile the caller hands in (the current one for
 * the read; the pre-save one for the recorder) — with the caller's suppression predicate applied exactly
 * where the read applies it. Priority order is the caller's.
 */
async function deriveStandingFacts(
  tx: Transaction,
  input: {
    personId: string;
    profile: CandidateProfile;
    suppressed: (sourceRef: string) => boolean;
  },
): Promise<DerivedFact[]> {
  const { personId, profile } = input;
  const factSuppressed = input.suppressed;
  // Source one: the candidate agent's own assessments, newest generation first — where every
  // posting-sourced fact is recorded. Bounded per person and read through the
  // ADR-0101 seam. (Source two, the companies' standing asks, is read further down.)
  const assessments = await listCandidateJobAssessmentsForPerson(tx, CANDIDATE_VIEWER, {
    personId,
    limit: ASSESSMENT_GAP_SCAN_LIMIT,
  });

  // Use only events the candidate knows about. A suggestion that disappears after a
  // private decline would reveal that decision (ADR-0137).
  const sourceJobIds = [...new Set(assessments.map((assessment) => assessment.jobId))];
  const liveJobIds = new Set<string>();
  const lapsedJobIds = new Set<string>();
  const refusedJobIds = new Set<string>();
  if (sourceJobIds.length > 0) {
    // The posting must still be live — an unpublished or vanished job serves nothing, and neither does
    // one that stopped recruiting (both person-visible), unless the person is in selection for it: a
    // selection in progress goes on after the stop.
    // The market is one pool (ADR-0070): the pair's employer comes from the JOB, never from the reader.
    const publishedRows = await tx
      .select({
        id: jobs.id,
        organizationId: jobs.organizationId,
        recruiting: sql<boolean>`${jobRecruitingSql()}`,
      })
      .from(jobs)
      .where(and(inArray(jobs.id, sourceJobIds), isNotNull(jobs.publishedAt)));
    const candidacyRows = await tx
      .select({ jobId: requisitions.jobId, state: candidacies.state })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .where(and(eq(candidacies.personId, personId), inArray(requisitions.jobId, sourceJobIds)));
    const withdrawn = await listWithdrawnSelections(tx, {
      personIds: [personId],
      jobIds: sourceJobIds,
    });
    const renewedJobIds = new Set(
      withdrawn.flatMap((selection) => (selection.renewedAt === null ? [] : [selection.jobId])),
    );
    const inSelectionJobIds = new Set<string>();
    for (const { jobId, state } of candidacyRows) {
      if (jobId === null) continue;
      // A terminal candidacy ends the pair (person-visible: their own application's end), unless the
      // person showed interest again after withdrawing.
      if (!terminalStates.has(state)) inSelectionJobIds.add(jobId);
      else if (!renewedJobIds.has(jobId)) lapsedJobIds.add(jobId);
    }
    for (const row of publishedRows) {
      if (row.recruiting || inSelectionJobIds.has(row.id)) liveJobIds.add(row.id);
    }
    // The person's OWN refusals (person-known by definition) park every pair
    // with the refused employer — resolved PER SOURCE JOB, because the
    // reader has no organization of their own to compare against.
    // BOUND rows only: a name-only refusal (`refused_org_id` NULL) names no org and parks
    // nothing until it binds.
    const refusalRows = await tx
      .select({ refusedOrgId: candidateRefusals.refusedOrgId })
      .from(candidateRefusals)
      .where(
        and(
          eq(candidateRefusals.personId, personId),
          isNotNull(candidateRefusals.refusedOrgId),
          isNull(candidateRefusals.revokedAt),
        ),
      );
    const refusedOrgIds = new Set(refusalRows.map((row) => row.refusedOrgId));
    for (const row of publishedRows) {
      if (refusedOrgIds.has(row.organizationId)) refusedJobIds.add(row.id);
    }
  }
  /** A posting can be a suggestion's source only while the pair is live for the person. */
  const isLiveSource = (jobId: string): boolean =>
    liveJobIds.has(jobId) && !lapsedJobIds.has(jobId) && !refusedJobIds.has(jobId);

  // ---- the empty material slots (one card per FACT) ---------------
  // The candidate agent recorded an empty material slot while assessing a posting: "the AI has no
  // material here" is a fact request by definition. Only the two slots the person can fill as a
  // standing fact are served (`SUGGESTED_ASSESSMENT_GAP_KINDS`); the rest of the gap vocabulary raises
  // no card. The scanned assessments are folded by the slot: however many live postings
  // were read with it empty, it is ONE card, keyed on the section itself, sourced from the newest
  // reading and counting the distinct postings — and it stands only while the section is STILL empty
  // in the current profile.
  const gapSeats = new Map<SuggestedAssessmentGapKind, FactSeat<SuggestedAssessmentGapKind>>();
  for (const assessment of assessments) {
    if (!isLiveSource(assessment.jobId)) continue;
    for (const gap of assessment.payload.gaps) {
      if (!isSuggestedGap(gap)) continue;
      const seat = gapSeats.get(gap);
      if (seat !== undefined) {
        seat.jobIds.add(assessment.jobId);
        continue;
      }
      gapSeats.set(gap, {
        record: gap,
        occurredAt: assessment.generatedAt,
        jobId: assessment.jobId,
        jobIds: new Set([assessment.jobId]),
      });
    }
  }
  const gapFacts: DerivedFact[] = [...gapSeats.entries()].flatMap(([gap, seat]) => {
    const sectionId = ASSESSMENT_GAP_SECTIONS[gap];
    if (!assessmentGapStands(gap, profile) || factSuppressed(sectionId)) return [];
    return [
      {
        suggestion: {
          ruleKey: GAP_RULE_KEYS[gap],
          target: { sectionId },
          factName: null,
          sourceEvent: {
            occurredAt: seat.occurredAt,
            jobId: seat.jobId,
            threadId: null,
            count: seat.jobIds.size,
          },
          sourceRef: sectionId,
        },
        standsIn: (current: CandidateProfile) => assessmentGapStands(gap, current),
      },
    ];
  });

  // ---- the unanswered requirements (one card per FACT) ----------------
  // The assessment recorded "this requirement could not be answered from the material" — an anchored,
  // person-visible fact of a shortage, so the ask is writing the answering fact. The scanned
  // assessments are folded by the fact's identifier: however many live postings recorded the same
  // fact, it is ONE card, sourced from the newest recording and counting the distinct postings. A
  // requirement fact then stands only against the CURRENT profile (a section still empty, a listed
  // skill still without its level), and a fact the person already answered `none` or `later` is
  // folded out per identifier. No requirement section is a slot section, so the two posting-sourced
  // folds never ask for one section twice. A company's ask never comes from an assessment row: it stands
  // on the chat's side (`conversation_asked_facts`, below).
  const requirementSeats = new Map<string, FactSeat>();
  for (const assessment of assessments) {
    if (!isLiveSource(assessment.jobId)) continue;
    for (const record of unansweredOf(assessment.payload)) {
      const ref = unansweredFactRef(record);
      const seat = requirementSeats.get(ref);
      if (seat !== undefined) {
        seat.jobIds.add(assessment.jobId);
        continue;
      }
      requirementSeats.set(ref, {
        record,
        occurredAt: assessment.generatedAt,
        jobId: assessment.jobId,
        jobIds: new Set([assessment.jobId]),
      });
    }
  }
  const requirementFacts: DerivedFact[] = [...requirementSeats.entries()]
    .filter(
      ([ref, seat]) => unansweredRequirementStands(seat.record, profile) && !factSuppressed(ref),
    )
    .map(([ref, seat]) => {
      const record = seat.record;
      return {
        suggestion: {
          ruleKey: UNANSWERED_REQUIREMENT_RULE_KEYS[record.axis],
          target: { sectionId: record.sectionId },
          factName: record.name,
          sourceEvent: {
            occurredAt: seat.occurredAt,
            jobId: seat.jobId,
            threadId: null,
            count: seat.jobIds.size,
          },
          sourceRef: ref,
        },
        standsIn: (current: CandidateProfile) => unansweredRequirementStands(record, current),
      };
    });

  // ---- the facts a company asked for in a chat (one card per SECTION) -------------------------
  // Source two: the standing asks — a company-side message asks for a section's fact and the
  // person's side has sent nothing after it (the read decides that, with the closed room, the passed
  // topic and the refused company). The asks are folded by the SECTION, newest asking message first:
  // however many chats ask for it, it is ONE card, sourced from the newest message and counting the
  // distinct chats. It stands only while the section is EMPTY in the profile — decided mechanically
  // by the one emptiness rule, so "nothing is written under this section" is true by construction —
  // and while the person has not answered `none` / `later` for the section.
  const emptySections = new Set<UnansweredQuestionSectionId>(emptyAskableSections(profile));
  const askedSeats = new Map<
    UnansweredQuestionSectionId,
    { occurredAt: Date; threadId: string; threadIds: Set<string> }
  >();
  for (const asked of await listStandingConversationAskedFacts(tx, { personId })) {
    const seat = askedSeats.get(asked.sectionId);
    if (seat !== undefined) {
      seat.threadIds.add(asked.threadId);
      continue;
    }
    askedSeats.set(asked.sectionId, {
      occurredAt: asked.askedAt,
      threadId: asked.threadId,
      threadIds: new Set([asked.threadId]),
    });
  }
  const askedFacts: DerivedFact[] = [...askedSeats.entries()]
    .filter(([sectionId]) => emptySections.has(sectionId) && !factSuppressed(sectionId))
    .map(([sectionId, seat]) => ({
      suggestion: {
        ruleKey: "question_unanswered" as const,
        target: { sectionId },
        factName: null,
        sourceEvent: {
          occurredAt: seat.occurredAt,
          jobId: null,
          threadId: seat.threadId,
          count: seat.threadIds.size,
        },
        sourceRef: sectionId,
      },
      standsIn: (current: CandidateProfile) => emptyAskableSections(current).includes(sectionId),
    }));

  // One section, one card: while a company's ask stands, the section wears the ask's face and the
  // posting-sourced fact of the same KEY steps back (it returns, under the same key, once the person
  // replied). A proficiency fact is keyed on the skill, not on a section, and is never displaced.
  const askedRefs = new Set(askedFacts.map((fact) => fact.suggestion.sourceRef));
  const postingFacts = [...gapFacts, ...requirementFacts].filter(
    (fact) => !askedRefs.has(fact.suggestion.sourceRef),
  );
  return [...postingFacts, ...askedFacts];
}

/**
 * The facts the person answered `none` for good: every `sourceRef` whose LATEST answer row is `none`
 * (the same latest-per-fact fold the read applies; a `written` row is transparent to it, a newer
 * `later` supersedes). A reader that would spend something to raise a fact — the chat's asked-fact
 * detection — asks this first, because no card can stand for these whatever it finds. An unknown
 * (well-formed) person id answers `[]`.
 */
export async function listPermanentlyDeclinedFactRefs(
  db: AnyDb,
  input: { personId: string },
): Promise<string[]> {
  const rows = await db
    .select({ sourceRef: suggestionDismissals.sourceRef, kind: suggestionDismissals.kind })
    .from(suggestionDismissals)
    .where(eq(suggestionDismissals.personId, input.personId))
    .orderBy(asc(suggestionDismissals.dismissedAt), asc(suggestionDismissals.id));
  return [...latestAnswerBySourceRef(rows).entries()]
    .filter(([, row]) => row.kind === "none")
    .map(([ref]) => ref);
}

export interface DismissSuggestionInput {
  /** The responding person (`persons.id` — the session person, never a form-picked id). */
  personId: string;
  ruleKey: SuggestionRuleKey;
  /** The suggestion's `sourceRef` as shown (the `none` match key). */
  sourceRef: string;
  /** The person's answer — `none` or `later`; `written` is the coordinator's record, never an input here. */
  kind: SuggestionAnswerKind;
  /** Injectable clock for tests (defaults to now). */
  now?: Date;
}

/**
 * Record "No" or "Later" in `suggestion_dismissals`. Appends a row; the reader folds
 * latest per fact (`sourceRef`), so re-answers simply supersede. An unknown person id throws a RangeError.
 * A `written` row is never taken here: it is not an answer the person gives (`recordWrittenFacts` writes it).
 */
export async function dismissSuggestion(
  db: AnyDb,
  input: DismissSuggestionInput,
): Promise<SuggestionDismissal> {
  const ruleKey = suggestionRuleKeySchema.parse(input.ruleKey);
  const kind = suggestionAnswerKindSchema.parse(input.kind);
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (person === undefined) {
      throw new RangeError(`person ${input.personId} does not exist in this organization`);
    }
    const [inserted] = await tx
      .insert(suggestionDismissals)
      .values({
        personId: input.personId,
        ruleKey,
        sourceRef: input.sourceRef,
        kind,
        dismissedAt: input.now ?? new Date(),
      })
      .returning();
    if (inserted === undefined) {
      throw new Error("suggestion dismissal was not recorded");
    }
    return inserted;
  });
}

/**
 * The profile fields a fact request can ask for — the only fields whose change can settle one: the five
 * a posting-sourced fact reads, plus the three only a company's chat ask can point at (work history,
 * desired locations, and the self-introduction — `basics.summary` alone, so a name or link edit stays on
 * the recorder's no-read path).
 */
const FACT_FIELDS: ReadonlyArray<(profile: CandidateProfile) => unknown> = [
  (profile) => profile.work,
  (profile) => profile.skills,
  (profile) => profile.desiredSalaries,
  (profile) => profile.desiredLocations,
  (profile) => profile.basics.summary,
  (profile) => profile.languages,
  (profile) => profile.education,
  (profile) => profile.certificates,
];

export interface RecordWrittenFactsInput {
  personId: string;
  /** The stored document before the save (the FOR UPDATE row the save read). */
  previous: CandidateProfile;
  /** The document as saved. */
  resume: CandidateProfile;
  /** Injectable clock for tests (defaults to now). */
  now?: Date;
}

/**
 * The coordinator's record that a fact was written: called by `saveCandidateProfile` — the ONE
 * profile write path, so the web editor, `update_candidate_profile`, `save_conditions` and the import
 * review all land here — after the version is appended, in the same transaction. When none of the sections
 * a request can ask for changed, nothing is read and nothing is written (the cost falls only on saves that
 * touched a fact-bearing section). Otherwise the derivation runs against the PRE-save document with no
 * suppression (a fact answered `none` and then written is still a fact written), and every fact that
 * stood before and stands no longer against the saved document gets one `written` row — under the face it
 * wore (a section a company asked for settles as `question_unanswered`). `written` never suppresses a
 * fact: the section's own emptiness decides.
 */
export async function recordWrittenFacts(
  tx: Transaction,
  input: RecordWrittenFactsInput,
): Promise<SuggestionDismissal[]> {
  const sectionsUnchanged = FACT_FIELDS.every(
    (field) =>
      JSON.stringify(field(input.previous) ?? null) === JSON.stringify(field(input.resume) ?? null),
  );
  if (sectionsUnchanged) return [];
  const personToken = await personTokenInTx(tx, input.personId);
  if (personToken === null) return [];
  const facts = await deriveStandingFacts(tx, {
    personId: input.personId,
    profile: input.previous,
    suppressed: () => false,
  });
  const settled = facts.filter((fact) => !fact.standsIn(input.resume));
  if (settled.length === 0) return [];
  const dismissedAt = input.now ?? new Date();
  return await tx
    .insert(suggestionDismissals)
    .values(
      settled.map((fact) => ({
        personId: input.personId,
        ruleKey: fact.suggestion.ruleKey,
        sourceRef: fact.suggestion.sourceRef,
        kind: "written" as const,
        dismissedAt,
      })),
    )
    .returning();
}
