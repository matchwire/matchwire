import { z } from "zod";
import { employerReportEventKindSchema, employerReportFunnelStageSchema } from "./employer-report";
import {
  EVALUATION_ASPECT_MAX_LENGTH,
  EVALUATION_ASPECT_OPTION_MAX_LENGTH,
} from "./evaluation-form";
import { SUPPORTED_LOCALES, type SupportedLocale } from "./locale";
import { en } from "./locales/en";
import { ja } from "./locales/ja";
import { zhHans } from "./locales/zh-Hans";
import { zhHant } from "./locales/zh-Hant";

/**
 * Request form — the ask vocabulary and the entry contract of the EMPLOYER side's deterministic ask engine.
 * The candidate side has its own vocabulary (`candidate-suggestion.ts`).
 *
 * The core format (research 15 §6-3): an ask is ONE of exactly
 * two kinds — `fact` (ask for a fact the AI cannot know, answered have/none/later) and `rework` (offer a redraft
 * of material that already exists, answered viewed). The vocabulary is CLOSED on purpose: duplicated pending
 * decisions and generic conversion-rate nudges have no kind to ride because those are separate tools.
 *
 * Every entry carries its source (why this ask stands — an ask that cannot name its source does not exist, BY
 * TYPE: `source`/`input`/`jobId` are non-optional) and NO copy: the UI builds wording from the rule id through
 * the i18n catalog (the ADR-0099 stance — no stored titles, no LLM).
 */

// ---------------------------------------------------------------------------
// The ask kinds and the answers
// ---------------------------------------------------------------------------

/** The two ask kinds — closed; non-input proposals and duplicated decisions have no type. */
export const ASK_KINDS = ["fact", "rework"] as const;
export const askKindSchema = z
  .enum(ASK_KINDS)
  .describe("fact = a have/none/later question; rework = redraft offer.");
export type AskKind = (typeof ASK_KINDS)[number];

/** Everything a reader can answer, across both kinds. */
export const ASK_RESPONSES = ["have", "none", "later", "viewed"] as const;
export const askResponseSchema = z
  .enum(ASK_RESPONSES)
  .describe("have/none/later answer a fact ask; viewed (saw the draft) answers a rework ask.");
export type AskResponse = (typeof ASK_RESPONSES)[number];

/** Which responses each kind accepts — the coherence wall `respondToAsk` parses against. */
export const ASK_KIND_RESPONSES: Record<AskKind, readonly AskResponse[]> = {
  fact: ["have", "none", "later"],
  rework: ["viewed"],
};

// ---------------------------------------------------------------------------
// source ref — mandatory on every entry
// ---------------------------------------------------------------------------

/**
 * The ask's source — a discriminated union because an ask stands on either a REAL event (`eventsForJobs`'
 * closed kind vocabulary), a MEASUREMENT (`flowForJobs`' stage-to-stage conversion rate), or a RECORD
 * AGGREGATE (the decision ledger + evaluation items' decline-answer cluster). Derived rows,
 * such as "N days without a reply", are deliberately excluded from the event vocabulary; yield-based asks use
 * the measurement arm instead of inventing an event.
 */
export const askSourceRefSchema = z
  .discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("event"),
      kind: employerReportEventKindSchema,
      occurredAt: z.date(),
    }),
    z.strictObject({
      type: z.literal("flow"),
      from: employerReportFunnelStageSchema,
      to: employerReportFunnelStageSchema,
      ratePct: z.int().min(0).max(100),
    }),
    z.strictObject({
      type: z.literal("records"),
      /** The choice aspect, as the evaluation items snapshot it. */
      aspect: z.string().trim().min(1).max(EVALUATION_ASPECT_MAX_LENGTH),
      /** The shared answer — the option text exactly as the form spells it. */
      answer: z.string().min(1).max(EVALUATION_ASPECT_OPTION_MAX_LENGTH),
      /** How many declined people share this (aspect, answer) — the aggregate the card must state. */
      count: z.int().min(1),
      /** Earliest decline instant among those people (`state_changed_at`). */
      from: z.date(),
      /** Latest decline instant among those people. */
      to: z.date(),
    }),
  ])
  .describe(
    "Source ref: a real report event, a stage-to-stage rate measurement, or a decline-record aggregate.",
  );
export type AskSourceRef = z.infer<typeof askSourceRefSchema>;

type DeclinePattern = { aspect: string; answer: string };

const draftCatalogs = { en, ja, "zh-Hans": zhHans, "zh-Hant": zhHant };

/** The saved zone travels with the text, even if the recipient lives elsewhere. */
export function interviewDraftText(
  startsAt: Date,
  locale: SupportedLocale,
  timeZone: string | null,
): string {
  const zone = timeZone ?? "UTC";
  const when = new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: zone,
  }).format(startsAt);
  return draftCatalogs[locale].interviewDraft(`${when} ${zone}`);
}

/** Callers without a display locale retain the original Japanese spelling. */
export function declinePatternDraftText(
  source: DeclinePattern,
  locale: SupportedLocale = "ja",
): string {
  return draftCatalogs[locale].declinePatternDraft(source.aspect, source.answer);
}

/**
 * The brief is shared across staff and locales. Both the report and the editor
 * suppress a suggestion already saved in any language, including older Japanese
 * drafts (ADR-0160). Keep those spellings readable when changing the templates.
 */
export function hasDeclinePatternDraft(
  criteria: string | null | undefined,
  source: DeclinePattern,
): boolean {
  return (
    !!criteria &&
    SUPPORTED_LOCALES.some((locale) => criteria.includes(declinePatternDraftText(source, locale)))
  );
}

// ---------------------------------------------------------------------------
// The employer rule vocabulary; the rules themselves live in the database layer
// ---------------------------------------------------------------------------

/** The closed employer rule ids — the i18n copy key and the response row's `rule` column. */
export const EMPLOYER_ASK_RULE_KEYS = [
  "tell_unwritten",
  "interview_criteria_gap",
  "reply_rate_talking_points",
  "interview_rate_slots",
  "agent_draft",
  "decline_pattern_tell",
] as const;
export const employerAskRuleSchema = z
  .enum(EMPLOYER_ASK_RULE_KEYS)
  .describe("Which deterministic catalog rule produced this ask.");
export type EmployerAskRule = (typeof EMPLOYER_ASK_RULE_KEYS)[number];

/**
 * Each rule's fixed kind — the two rework rules are `agent_draft` (reachable only through the draft
 * seam) and `decline_pattern_tell` (the decline-cluster draft, whose draft is the
 * deterministic template rather than a provider's).
 */
export const EMPLOYER_ASK_RULE_KIND: Record<EmployerAskRule, AskKind> = {
  tell_unwritten: "fact",
  interview_criteria_gap: "fact",
  reply_rate_talking_points: "fact",
  interview_rate_slots: "fact",
  agent_draft: "rework",
  decline_pattern_tell: "rework",
};

/**
 * The ask's input path — mandatory because an ask with nowhere to write the answer cannot be constructed.
 * `tell` → `/jobs/:jobId/tell`, `pipeline` → `/jobs/:jobId` (surface the capacity), and `thread` →
 * `/messages/:threadId` (a rework draft's conversation).
 */
export const employerAskInputRefSchema = z
  .discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("tell"),
      jobId: z.uuid(),
    }),
    z.strictObject({ kind: z.literal("pipeline"), jobId: z.uuid() }),
    z.strictObject({ kind: z.literal("thread"), threadId: z.uuid() }),
  ])
  .describe("Input path: the surface where the answer gets written.");

/**
 * One derived ask. `source`/`input`/`jobId` are non-optional, so the type cannot represent an ask without a
 * source or input path. No title/body rides the payload (rule-keyed i18n). `refKey` is the suppression identity
 * within (job, rule): `""` for fact rules (one standing ask per rule per job), the draft ref for `agent_draft`
 * (a NEW draft is a NEW ask).
 */
export const employerAskEntrySchema = z
  .strictObject({
    rule: employerAskRuleSchema,
    kind: askKindSchema,
    jobId: z.uuid(),
    source: askSourceRefSchema,
    input: employerAskInputRefSchema,
    refKey: z.string(),
  })
  .refine((entry) => entry.kind === EMPLOYER_ASK_RULE_KIND[entry.rule], {
    message: "kind must match the rule's catalog kind",
    path: ["kind"],
  })
  .describe("One next-move entry: rule + mandatory source + mandatory input path.");
export type EmployerAskEntry = z.infer<typeof employerAskEntrySchema>;

/** The `asksForJobs` read result — derived per read, never stored. */
export const employerAsksSchema = z
  .strictObject({ items: z.array(employerAskEntrySchema) })
  .describe("Next moves: the merged asks across the selected jobs.");
export type EmployerAsks = z.infer<typeof employerAsksSchema>;

/**
 * `respondToAsk`'s parse wall: unknown rules and kind-incoherent responses (have on a rework rule, viewed on a
 * fact rule) are rejected BEFORE any DB read — rejected by the type/parse wall, never stored as a contradiction.
 */
export const employerAskResponseInputSchema = z
  .strictObject({
    rule: employerAskRuleSchema,
    refKey: z.string().default(""),
    response: askResponseSchema,
  })
  .refine(
    (input) =>
      (ASK_KIND_RESPONSES[EMPLOYER_ASK_RULE_KIND[input.rule]] as readonly string[]).includes(
        input.response,
      ),
    { message: "response must match the rule's kind vocabulary", path: ["response"] },
  )
  .describe("respondToAsk input: rule + refKey identity + a kind-coherent response.");
