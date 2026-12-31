import { z } from "zod";
import { writtenBy } from "./text-author";
import { COMPLETENESS_SECTION_IDS } from "./completeness";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

/**
 * Requests for you — the candidate suggestion contract.
 *
 * Every suggestion asks for a fact the AI cannot know (the evidence principle), answered
 * have/none/later. There is no second kind of suggestion, and adding one is a journey-level decision:
 * a standing request must cite a fact of a problem as its source (ADR-0160).
 *
 * Every suggestion is ONE fact the person can add: its `sourceRef` is the fact's own identifier, so
 * however many postings record it there is one card and one answer. Every suggestion carries its source event
 * (why this suggestion stands) — a rule that cannot name its source event returns nothing. No copy rides the
 * payload: the UI builds wording from `ruleKey` + params through the catalog (ADR-0099). Every standing
 * suggestion is one `fact` decision in the person's queue (`candidateFactDecisionSchema`) — there is
 * no cap on how many stand at once.
 */

/**
 * In priority order, each `ruleKey` identifies both a fact and the rule that
 * detects its absence. The first two cover gaps found when reading a posting.
 * The next four cover unanswered requirements. The last covers an unanswered
 * question in chat when the corresponding profile section is empty.
 */
export const SUGGESTION_RULE_KEYS = [
  // The skills section is empty: no comparison with the posting's skills could be made.
  "skills_empty",
  "desired_salary_empty",
  // A listed skill carries no proficiency where a posting sets a floor — the one fact with a name.
  "skill_proficiency_missing",
  // A posting requires a language / an education level / a certification and the section is empty.
  "languages_empty",
  "education_empty",
  "certificates_empty",
  // LAST in the vocabulary's order: a company asked for this section's fact in a chat, the person has not
  // replied yet, and the section is empty. One section is one card — this face WINS over a posting-sourced
  // fact of the same section while the ask stands.
  "question_unanswered",
] as const;
export const suggestionRuleKeySchema = z
  .enum(SUGGESTION_RULE_KEYS)
  .describe("Which fact this suggestion asks for — and the deterministic rule that detected it.");
export type SuggestionRuleKey = (typeof SUGGESTION_RULE_KEYS)[number];

/**
 * The answer row's vocabulary (`suggestion_dismissals.kind`): `none` = permanent for the fact and
 * `later` = snooze are the person's own two answers; `written` is the coordinator's record that the fact was
 * written — appended by the profile save when a standing fact settles, and by the seat's inline line —
 * never an answer the person gives, and never a suppression.
 */
export const SUGGESTION_DISMISSAL_KINDS = ["none", "later", "written"] as const;
export const suggestionDismissalKindSchema = z
  .enum(SUGGESTION_DISMISSAL_KINDS)
  .describe(
    '"none" suppresses the same fact (sourceRef) for good; "later" snoozes it for a while; "written" ' +
      "records that the fact was written into the profile (the coordinator's record, never an answer).",
  );
export type SuggestionDismissalKind = (typeof SUGGESTION_DISMISSAL_KINDS)[number];

/** The two answers a person gives — the web action's, `dismiss_suggestion`'s and `dismissSuggestion`'s input. */
export const SUGGESTION_ANSWER_KINDS = ["none", "later"] as const;
export const suggestionAnswerKindSchema = z
  .enum(SUGGESTION_ANSWER_KINDS)
  .describe(
    '"none" suppresses the same fact (sourceRef) for good; "later" snoozes it for a while.',
  );
export type SuggestionAnswerKind = (typeof SUGGESTION_ANSWER_KINDS)[number];

/** The one-click navigation target: a completeness section. */
export const suggestionTargetSchema = z
  .strictObject({
    sectionId: z
      .enum(COMPLETENESS_SECTION_IDS)
      .describe("Profile section ID for adding this fact."),
  })
  .describe("Where the suggestion's one-click action lands.");

/**
 * The dismissal match key's ceiling (ADR-0153 tier): every legal `sourceRef` — a fact identifier, whose
 * proficiency name segment is truncated schema-side — fits inside it, and the web dismiss contract
 * enforces the same number.
 */
export const SUGGESTION_SOURCE_REF_MAX_LENGTH = 128;

export const suggestionSourceEventSchema = z
  .strictObject({
    occurredAt: z
      .date()
      .describe(
        "When the newest source of this fact happened: the assessment's generated_at, or — for " +
          "question_unanswered — when the company sent the newest message that asks for it.",
      ),
    jobId: z
      .uuid()
      .nullable()
      .describe(
        "Job ID for the most recent example. Null for question_unanswered, which comes from a chat message.",
      ),
    threadId: z
      .uuid()
      .nullable()
      .describe(
        "For question_unanswered, the ID of the chat with the most recent unanswered company question about this fact.",
      ),
    count: z
      .number()
      .int()
      .positive()
      .describe(
        "How many distinct sources stand behind this same fact (≥ 1): live postings within the scanned " +
          "window, or — for question_unanswered — chats asking for it that the person has not replied " +
          "to. `jobId` / `threadId` and `occurredAt` name the newest of them.",
      ),
  })
  .describe(
    "The source event — why this suggestion stands: the newest posting matchwire read with the fact " +
      "missing (and how many postings did), or the newest unreplied chat message asking for it (and how " +
      "many chats do). Mandatory on every suggestion.",
  );

export const candidateSuggestionSchema = z
  .strictObject({
    ruleKey: suggestionRuleKeySchema,
    target: suggestionTargetSchema,
    factName: writtenBy("company", z.string().min(1).max(STRING_SHORT_MAX_LENGTH))
      .nullable()
      .describe(
        "The posting's spelling of the skill whose proficiency is missing (skill_proficiency_missing " +
          "only); null for every other kind.",
      ),
    sourceEvent: suggestionSourceEventSchema,
    sourceRef: writtenBy(
      "matchwire",
      z.string().min(1).max(SUGGESTION_SOURCE_REF_MAX_LENGTH),
    ).describe(
      "The fact's own identifier and the dismissal match key: the empty section's id (`work`, " +
        "`skills`, `desiredSalary`, `desiredLocations`, `basics`, `languages`, `education`, " +
        "`certificates`) or `proficiency:<normalized skill>` — one per fact, however many postings " +
        "record it or companies ask for it.",
    ),
  })
  .describe("One entry of Requests for you: one fact, its target, and its mandatory source event.")
  .superRefine((suggestion, context) => {
    if ((suggestion.ruleKey === "skill_proficiency_missing") !== (suggestion.factName !== null)) {
      context.addIssue({
        code: "custom",
        message: "factName is non-null exactly for skill_proficiency_missing",
      });
    }
    const asked = suggestion.ruleKey === "question_unanswered";
    if (asked !== (suggestion.sourceEvent.threadId !== null)) {
      context.addIssue({
        code: "custom",
        message: "sourceEvent.threadId is non-null exactly for question_unanswered",
      });
    }
    if (asked !== (suggestion.sourceEvent.jobId === null)) {
      context.addIssue({
        code: "custom",
        message: "sourceEvent.jobId is null exactly for question_unanswered",
      });
    }
  });
export type CandidateSuggestion = z.infer<typeof candidateSuggestionSchema>;
