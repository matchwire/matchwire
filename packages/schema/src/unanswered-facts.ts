import { z } from "zod";
import type { CandidateProfile } from "./candidate";
import { normalizeSkillTerm } from "./candidate-facets";
import type { CompletenessSectionId } from "./completeness";
import type { JobPosting } from "./job";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

const LOWERCASE_A_CHAR_CODE = 97;

/**
 * The "answered nothing" record: the fact that the nightly assessment could not answer a concrete
 * requirement (a published posting's structured axis) from the material it actually read. The record rides
 * `candidate_job_assessments.payload.unanswered` — produced by the nightly run, expired by digest change,
 * erased with the person — and is the ONLY source the requirement facts of the suggestion engine may serve
 * from (ADR-0160: a request returns only on a genuine defect signal).
 *
 * The assessment reads no chat: a fact a company asked for in a chat is recorded on the chat's side
 * (`conversation_asked_facts`), where it can stand exactly until the person replies.
 *
 * The only free text a record carries is the posting's own spelling of a skill.
 */

/**
 * A missing skill may mean the person lacks it. Ask about a missing proficiency only for
 * a skill already on the profile.
 */
export const UNANSWERED_REQUIREMENT_AXES = [
  "language",
  "education",
  "certification",
  "skill_proficiency",
] as const;
export const unansweredRequirementAxisSchema = z.enum(UNANSWERED_REQUIREMENT_AXES);
export type UnansweredRequirementAxis = z.infer<typeof unansweredRequirementAxisSchema>;

/** The section value range of a record, in axis order. */
export const UNANSWERED_REQUIREMENT_SECTION_IDS = [
  "languages",
  "education",
  "certificates",
  "proficiency",
] as const satisfies readonly CompletenessSectionId[];
export type UnansweredRequirementSectionId = (typeof UNANSWERED_REQUIREMENT_SECTION_IDS)[number];

/**
 * Which profile section answers each requirement axis. Total over {@link UNANSWERED_REQUIREMENT_AXES} — adding
 * an axis forces the section adjudication, the `ASSESSMENT_GAP_SECTIONS` discipline.
 */
export const UNANSWERED_REQUIREMENT_SECTIONS: Record<
  UnansweredRequirementAxis,
  UnansweredRequirementSectionId
> = {
  language: "languages",
  education: "education",
  certification: "certificates",
  skill_proficiency: "proficiency",
};

/**
 * The sections a company's chat question may point at — the asked-fact detection's vocabulary. Locked to
 * the `ASSESSMENT_GAP_SECTIONS` value range, which a totality test pins: a section the profile's own
 * emptiness fold cannot name would let a suggestion say "nothing is written here" about a section that is
 * not empty, and the suggestion could then never settle by writing the answer.
 */
export const UNANSWERED_QUESTION_SECTION_IDS = [
  "work",
  "skills",
  "desiredSalary",
  "desiredLocations",
  "basics",
  "languages",
  "education",
  "certificates",
] as const;
export const unansweredQuestionSectionSchema = z.enum(UNANSWERED_QUESTION_SECTION_IDS);
export type UnansweredQuestionSectionId = z.infer<typeof unansweredQuestionSectionSchema>;

/**
 * One record: the posting axis that asked, and — for the one per-entry axis — the name that
 * identifies which entry is missing. The language, education and certification axes are recorded PER
 * SECTION (the section is empty while a posting asks for that axis), so they carry no name: "English is
 * missing" is a fact the person cannot always add, "the language section is empty" is one they always can.
 */
export const unansweredRequirementFactSchema = z
  .strictObject({
    /**
     * The one kind there is. The key stays because every stored record holds it and this strict object
     * refuses an unknown key: without it, every stored record would drop. The query in `@matchwire/db`
     * that finds the source rows matches on it too, because older rows also hold records of another kind.
     */
    kind: z.literal("requirement"),
    axis: unansweredRequirementAxisSchema,
    /**
     * The posting's spelling of the skill whose proficiency is missing; non-null exactly for
     * `skill_proficiency`. Mirrors posting requirement names, whose write boundary tiers them at the same
     * ceiling (ADR-0153 — `JOB_POSTING_STRING_LIMITS`).
     */
    name: z.string().min(1).max(STRING_SHORT_MAX_LENGTH).nullable(),
    sectionId: z.enum(UNANSWERED_REQUIREMENT_SECTION_IDS),
  })
  .superRefine((fact, context) => {
    if (UNANSWERED_REQUIREMENT_SECTIONS[fact.axis] !== fact.sectionId) {
      context.addIssue({
        code: "custom",
        message: `sectionId must be ${UNANSWERED_REQUIREMENT_SECTIONS[fact.axis]} for axis ${fact.axis}`,
      });
    }
    if ((fact.axis === "skill_proficiency") !== (fact.name !== null)) {
      context.addIssue({
        code: "custom",
        message: "name is non-null exactly for the skill_proficiency axis",
      });
    }
  });
export type UnansweredRequirementFact = z.infer<typeof unansweredRequirementFactSchema>;

/** Older rows may omit `unanswered`. Interpret that as no recorded gaps. */
export function unansweredOf(payload: {
  unanswered?: readonly UnansweredRequirementFact[];
}): readonly UnansweredRequirementFact[] {
  return payload.unanswered ?? [];
}

/**
 * The proficiency identifier's name segment ceiling. Posting skill names run to 256; the fact identifier is
 * the suggestion's dismissal key and must fit the web dismiss contract's 128, and
 * {@link UNANSWERED_PROFICIENCY_REF_PREFIX} spends 12 — 80 keeps the whole key ≤92 while two distinct
 * skills truncating equal merely share one dismissal, never resurface one.
 */
export const UNANSWERED_FACT_NAME_MAX_LENGTH = 80;

/** The proficiency fact's identifier prefix; the rest is the normalized skill name. */
export const UNANSWERED_PROFICIENCY_REF_PREFIX = "proficiency:";

/**
 * The identifier of the FACT one record names — the suggestion's `sourceRef` and dismissal
 * key. It names the fact itself, never the assessment that recorded it: a per-section axis is its
 * section (`languages` / `education` / `certificates`), a proficiency gap is `proficiency:<normalized
 * skill>`. So every posting that records the same fact shares one identifier, a "none" answer stays
 * answered while the SAME fact stands however often `generated_at` moves or another posting asks (the
 * loop ADR-0160 removed must not return), and a new skill is a new fact that legitimately surfaces.
 */
export function unansweredFactRef(fact: UnansweredRequirementFact): string {
  if (fact.name === null) return fact.sectionId;
  // The ceiling counts UTF-16 units (the web cap's `z.string().max` unit), but a cut through an
  // astral pair would leave a lone surrogate that survives no DB round-trip — and the identifier must
  // reproduce byte-identically forever. Drop the dangling high surrogate instead.
  const sliced = normalizeSkillTerm(fact.name).slice(0, UNANSWERED_FACT_NAME_MAX_LENGTH);
  const name = /[\uD800-\uDBFF]$/.test(sliced) ? sliced.slice(0, -1) : sliced;
  return `${UNANSWERED_PROFICIENCY_REF_PREFIX}${name}`;
}

/**
 * Whether a recorded requirement fact still stands against the CURRENT profile — the
 * read-time half of "honoring a request settles it" (ADR-0160): the nightly run re-records only when the
 * pair's digest moves, so the reader checks the section itself and a fact the person has since written
 * serves nothing. The same predicate the detector applies at write time, on one record.
 */
export function unansweredRequirementStands(
  fact: UnansweredRequirementFact,
  profile: DetectableProfile,
): boolean {
  switch (fact.axis) {
    case "language":
      return (profile.languages ?? []).length === 0;
    case "education":
      return (profile.education ?? []).length === 0;
    case "certification":
      return (profile.certificates ?? []).length === 0;
    case "skill_proficiency": {
      const key = normalizeSkillTerm(fact.name ?? "");
      const entries = (profile.skills ?? []).filter(
        (skill) => normalizeSkillTerm(skill.name) === key,
      );
      return entries.length > 0 && entries.every((skill) => skill.proficiency === undefined);
    }
  }
}

type DetectableProfile = Pick<
  CandidateProfile,
  "languages" | "education" | "certificates" | "skills"
>;

type DetectablePosting = Pick<
  JobPosting,
  | "languageRequirements"
  | "educationRequirement"
  | "certificationRequirements"
  | "skillRequirements"
>;

const requirementFact = (
  axis: UnansweredRequirementAxis,
  name: string | null,
): UnansweredRequirementFact => ({
  kind: "requirement",
  axis,
  name,
  sectionId: UNANSWERED_REQUIREMENT_SECTIONS[axis],
});

/**
 * Record only missing facts the person could add. An empty requested section or a listed
 * skill missing a required proficiency qualifies. A mismatch with a stated value does
 * not.
 */
export function detectUnansweredRequirements(
  posting: DetectablePosting,
  profile: DetectableProfile,
): UnansweredRequirementFact[] {
  const facts: UnansweredRequirementFact[] = [];

  if (
    (posting.languageRequirements ?? []).some((requirement) => requirement.level !== "none") &&
    (profile.languages ?? []).length === 0
  ) {
    facts.push(requirementFact("language", null));
  }

  const isEducationRequirementUnanswered =
    posting.educationRequirement !== undefined &&
    posting.educationRequirement.minLevel !== "none" &&
    (profile.education ?? []).length === 0;
  if (isEducationRequirementUnanswered) {
    facts.push(requirementFact("education", null));
  }

  if (
    (posting.certificationRequirements ?? []).length > 0 &&
    (profile.certificates ?? []).length === 0
  ) {
    facts.push(requirementFact("certification", null));
  }

  const skillsByName = new Map<string, boolean>();
  for (const skill of profile.skills ?? []) {
    const key = normalizeSkillTerm(skill.name);
    skillsByName.set(key, (skillsByName.get(key) ?? false) || skill.proficiency !== undefined);
  }
  for (const requirement of posting.skillRequirements ?? []) {
    if (requirement.necessity !== "required" || requirement.minProficiency === undefined) continue;
    if (skillsByName.get(normalizeSkillTerm(requirement.name)) === false) {
      facts.push(requirementFact("skill_proficiency", requirement.name));
    }
  }

  const seen = new Set<string>();
  return facts.filter((fact) => {
    const ref = unansweredFactRef(fact);
    if (seen.has(ref)) return false;
    seen.add(ref);
    return true;
  });
}

function isPositionOutsideAlphabet(index: number) {
  return !Number.isInteger(index) || index < 0 || index > 25;
}

/**
 * The reference name a chat message rides under when the asked-fact detection reads it: `msg-a`, `msg-b`, …
 * in the order supplied. Deliberately NOT the message id — a short name is cheap to copy exactly and
 * impossible to confuse with another chat's message — and deliberately digit-free, so an eval can pin it as
 * a plain string. The detection window is ten messages; the alphabet's 26 is the hard ceiling.
 */
export function askedFactMessageRef(index: number): string {
  if (isPositionOutsideAlphabet(index)) {
    throw new RangeError("an asked-fact message ref exists for positions 0 to 25 only");
  }
  return `msg-${String.fromCharCode(LOWERCASE_A_CHAR_CODE + index)}`;
}

/**
 * An asked-fact candidate as the MODEL returned it — bare strings, so a hallucinated ref or section is a
 * value {@link seatAskedProfileFacts} drops, not a parse error upstream.
 */
export interface AskedProfileFactCandidate {
  messageRef: string;
  sectionId: string;
}

export interface SeatedAskedProfileFacts {
  /** The seated pairs, in supply order of their message, each carrying the message id its ref named. */
  seated: Array<{ messageId: string; sectionId: UnansweredQuestionSectionId }>;
  /** Candidates that named an unsupplied ref or an unsupplied section — a COUNT only. */
  dropped: number;
}

/**
 * THE qualification of the asked-fact detection: a candidate is seated only when its `messageRef` is a
 * reference name actually supplied AND its `sectionId` is one of the EMPTY sections actually supplied (so a
 * section outside the vocabulary, or a section the profile already fills, can never be seated). Exact
 * duplicates collapse to one seat.
 */
export function seatAskedProfileFacts(
  candidates: readonly AskedProfileFactCandidate[],
  supplied: {
    /** The supplied messages, in supply order: reference name → message id. */
    messages: ReadonlyArray<{ ref: string; messageId: string }>;
    /** The empty sections the detection was told it may name. */
    sections: readonly UnansweredQuestionSectionId[];
  },
): SeatedAskedProfileFacts {
  const messageByRef = new Map(
    supplied.messages.map((message, order) => [
      message.ref,
      { messageId: message.messageId, order },
    ]),
  );
  const sections = new Set<string>(supplied.sections);
  const seatedByKey = new Map<
    string,
    { messageId: string; sectionId: UnansweredQuestionSectionId; order: number }
  >();
  let dropped = 0;
  for (const candidate of candidates) {
    const message = messageByRef.get(candidate.messageRef.trim());
    const section = unansweredQuestionSectionSchema.safeParse(candidate.sectionId);
    const isUnseatableCandidate =
      message === undefined || !section.success || !sections.has(section.data);
    if (isUnseatableCandidate) {
      dropped += 1;
      continue;
    }
    // Keyed on the pair: an exact duplicate lands on the seat it already has.
    seatedByKey.set(`${message.messageId} ${section.data}`, {
      messageId: message.messageId,
      sectionId: section.data,
      order: message.order,
    });
  }
  const sectionOrder = (sectionId: UnansweredQuestionSectionId): number =>
    UNANSWERED_QUESTION_SECTION_IDS.indexOf(sectionId);
  const seated = [...seatedByKey.values()]
    .sort((a, b) => a.order - b.order || sectionOrder(a.sectionId) - sectionOrder(b.sectionId))
    .map(({ messageId, sectionId }) => ({ messageId, sectionId }));
  return { seated, dropped };
}
