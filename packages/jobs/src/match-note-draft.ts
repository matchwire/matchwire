import {
  type DraftInterestNoteDeps,
  draftInterestNote,
  POSTING_EXCERPT_MAX_LENGTH,
  summarizeProfileForDraft,
} from "@matchwire/agent";
import {
  type AnyDb,
  ASSESSMENT_RUN_LOCALE,
  getEffectiveDraftingInstructions,
  listStandingMatchCards,
  type LlmSpendLane,
  MATCH_ROUND_SIZE,
  persons,
  setMatchCardDraft,
} from "@matchwire/db";
import { telemetrySettings } from "@matchwire/observability";
import {
  candidateProfileSchema,
  jobPostingSchema,
  type MatchNoteDraftPayload,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { spendLlmAttempt } from "./llm-spend";

/**
 * The match-note drafts (D-087): when a person's round is put out,
 * the draw enqueues this task once per person, and it prepares matchwire's
 * draft of the note to the company on every standing card of the round that
 * has none — in the round's order, at most one round's worth per run — with
 * the interest-note generator (`draftInterestNote`) under the person's
 * instruction for answering a match (`match`, ADR-0235 §4): read ONCE at the
 * start of the run, so every card of one run is drafted under the same
 * instruction — the default until the person rewrites it on the settings tab
 * or over MCP. Generation happens only here and on the person's
 * request for a new draft (D-115). Reading a job page prepares nothing (D-052), saving an
 * instruction prepares nothing either, and a card that already holds a draft
 * is left as it is, so a second run writes nothing.
 *
 * What the generator sees of the person is `summarizeProfileForDraft`'s
 * projection — headline, summary, work, skills, languages, education,
 * certificates — never the name, a contact channel or a desired condition
 * (product canon §6: a draft never carries them). Every attempt lands on the
 * service-wide spend ledger (ADR-0199) and nothing stops the run; an attempt
 * that yields nothing leaves the card's box empty rather than failing the
 * task.
 */

/** The ledger lane the drafts spend on — the candidate's own background band. */
export const MATCH_NOTE_DRAFT_LANE: LlmSpendLane = "candidate_assessment";

/** How many cards one run drafts for — one round's worth, the draw's own constant. */
export const MATCH_NOTE_DRAFT_CARDS_PER_RUN = MATCH_ROUND_SIZE;

/** Injectable seams (defaults are the real ones). */
export interface MatchNoteDraftDeps {
  /** The run's "now" — the instant every draft of this run carries. */
  now?: () => Date;
  /** The draft seam's deps (tests inject `generate`). */
  draft?: DraftInterestNoteDeps;
}

/** One run's observable outcome (the worker logs it). */
export interface MatchNoteDraftResult {
  /** Cards that received a draft. */
  drafted: number;
  /** If generation yields nothing, the box stays empty until the person requests a draft. */
  empty: number;
}

/** Draft the notes of one person's standing cards that have none (the task body). */
export async function runMatchNoteDraft(
  db: AnyDb,
  payload: MatchNoteDraftPayload,
  deps: MatchNoteDraftDeps = {},
): Promise<MatchNoteDraftResult> {
  const now = deps.now?.() ?? new Date();
  const result: MatchNoteDraftResult = { drafted: 0, empty: 0 };
  const cards = (await listStandingMatchCards(db, { personId: payload.personId, now }))
    .filter((card) => card.draft === null)
    .slice(0, MATCH_NOTE_DRAFT_CARDS_PER_RUN);
  if (cards.length === 0) return result;
  const [person] = await db
    .select({ resume: persons.resume })
    .from(persons)
    .where(eq(persons.id, payload.personId))
    .limit(1);
  if (person === undefined) return result;
  const profileSummary = summarizeProfileForDraft(
    candidateProfileSchema.parse(person.resume),
    ASSESSMENT_RUN_LOCALE,
  );
  // The instruction in force at the start of the run, in the language the
  // draft is written in — one read, every card of this run under it.
  const { instruction } = (
    await getEffectiveDraftingInstructions(db, payload.personId, ASSESSMENT_RUN_LOCALE)
  ).match;
  for (const card of cards) {
    const posting = jobPostingSchema.safeParse(card.posting);
    if (!posting.success) {
      result.empty += 1;
      continue;
    }
    const text = await spendLlmAttempt(db, { lane: MATCH_NOTE_DRAFT_LANE, now }, () =>
      draftInterestNote(
        {
          jobTitle: card.jobTitle,
          orgName: card.companyName,
          postingExcerpt: posting.data.description.slice(0, POSTING_EXCERPT_MAX_LENGTH),
          profileSummary,
          locale: ASSESSMENT_RUN_LOCALE,
          instruction,
        },
        { telemetry: telemetrySettings("draft-match-note"), ...deps.draft },
      ),
    );
    if (text === null) {
      result.empty += 1;
      continue;
    }
    // A card answered between the read and the write takes no draft (`false`) — nothing to count.
    if (
      await setMatchCardDraft(db, {
        personId: payload.personId,
        jobId: card.jobId,
        draft: text,
        now,
      })
    ) {
      result.drafted += 1;
    }
  }
  return result;
}
