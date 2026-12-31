import { z } from "zod";
import type { CandidateProfile } from "./candidate";
import { resolveLanguageTier } from "./language-catalog";
import { resolveDesiredSalaryRows } from "./salary-rows";

/**
 * Profile completeness meter.
 *
 * Pure and deterministic — no I/O, no clock — so the web editor and profile
 * MCP tools expose the IDENTICAL number by calling this one function. The
 * weight table below is the single source of truth:
 * each section contributes exactly its weight when its presence condition
 * holds; the weights sum to 100.
 */

/**
 * Stable section identifiers, in the order the UI renders them. The weight
 * table (RULES) is a SUBSET in this display order — `proficiency` stays a
 * section id (ask targets, `/profile?focus=proficiency`, section labels)
 * without a weight row: proficiency asks are event-anchored only (the
 * unanswered `skill_proficiency` requirement), never a standing
 * completeness walk stop.
 */
export const COMPLETENESS_SECTION_IDS = [
  "basics",
  "work",
  "education",
  "skills",
  "proficiency",
  "languages",
  "desiredSalary",
  "mobility",
  "desiredLocations",
  "certificates",
] as const;

export type CompletenessSectionId = (typeof COMPLETENESS_SECTION_IDS)[number];

export interface CompletenessSection {
  /** Which weight-table row this is. */
  id: CompletenessSectionId;
  /** Whether the row's presence condition holds for this profile. */
  met: boolean;
  /** The row's contribution to the score when met (weights sum to 100). */
  weight: number;
}

export interface ProfileCompleteness {
  /** 0-100: the sum of the met sections' weights. */
  score: number;
  /**
   * Every weight-table row with its met/unmet state, so the UI can render
   * "what to fill next" without re-deriving the conditions.
   */
  sections: CompletenessSection[];
}

/**
 * Zod mirror of {@link ProfileCompleteness} (ADR-0073): MCP tool
 * `outputSchema`s derive from the canonical contract instead of hand-rolling
 * the shape. `profileCompleteness` output always parses against it (the
 * completeness property test is the witness); the compile-time assertions
 * below keep the schema and the interface from drifting apart.
 */
export const profileCompletenessSchema = z
  .strictObject({
    score: z
      .number()
      .int()
      .min(0)
      .max(100)
      .describe("0-100: the sum of the met sections' weights."),
    sections: z
      .array(
        z.strictObject({
          id: z.enum(COMPLETENESS_SECTION_IDS).describe("The part of the profile being checked."),
          met: z.boolean().describe("Whether the profile includes this information."),
          weight: z
            .number()
            .int()
            .min(0)
            .max(100)
            .describe(
              "Points earned for this part of the profile. All parts together add up to 100.",
            ),
        }),
      )
      .describe("Each part of the profile and whether it is complete."),
  })
  .describe("Profile completeness: the locked weight table scored for one profile.");

// Compile-time drift locks: the schema's inferred type and the hand-written
// interface must stay mutually assignable (either direction breaking fails
// `pnpm typecheck`).
type _SchemaMatchesInterface =
  z.infer<typeof profileCompletenessSchema> extends ProfileCompleteness ? true : never;
type _InterfaceMatchesSchema =
  ProfileCompleteness extends z.infer<typeof profileCompletenessSchema> ? true : never;
const _completenessDriftLock: [_SchemaMatchesInterface, _InterfaceMatchesSchema] = [true, true];
void _completenessDriftLock;

interface SectionRule {
  id: CompletenessSectionId;
  weight: number;
  met(profile: CandidateProfile): boolean;
}

/** The locked weight table (sums to 100). */
const RULES: readonly SectionRule[] = [
  {
    id: "basics",
    weight: 10,
    met: (p) => (p.basics.summary ?? "").trim() !== "",
  },
  { id: "work", weight: 20, met: (p) => (p.work?.length ?? 0) >= 1 },
  { id: "education", weight: 10, met: (p) => (p.education?.length ?? 0) >= 1 },
  // Only a posting that requires a minimum proficiency can prompt this
  // question. The regular completeness check must never ask it.
  { id: "skills", weight: 20, met: (p) => (p.skills?.length ?? 0) >= 3 },
  // Met = any entry resolves to a common-ladder tier (fluency); a name-only
  // entry answers no level question.
  {
    id: "languages",
    weight: 10,
    met: (p) => (p.languages ?? []).some((l) => resolveLanguageTier(l) !== undefined),
  },
  // "Has a desired salary" = at least one desiredSalaries row. Current salary
  // has neither a row nor a section id: the desiredSalary SECTION (a name for
  // the salary domain, not a document key) carries the domain's whole weight,
  // so the standing walk can never ask for sensitive money data no consumer
  // reads.
  {
    id: "desiredSalary",
    weight: 15,
    met: (p) => resolveDesiredSalaryRows(p).length >= 1,
  },
  { id: "mobility", weight: 5, met: (p) => p.mobility !== undefined },
  {
    id: "desiredLocations",
    weight: 5,
    met: (p) => (p.desiredLocations?.length ?? 0) >= 1,
  },
  // Count certificates alone. The agent uses them for assessments, matching
  // and summaries. Awards and links (basics.profiles / basics.url) do not count.
  {
    id: "certificates",
    weight: 5,
    met: (p) => (p.certificates?.length ?? 0) >= 1,
  },
];

/**
 * Score a canonical profile against the locked weight table. The caller is
 * expected to pass a PARSED {@link CandidateProfile} (this function never
 * validates); every boundary exposes the same number by calling this function.
 */
export function profileCompleteness(profile: CandidateProfile): ProfileCompleteness {
  const sections = RULES.map(({ id, weight, met }) => ({ id, weight, met: met(profile) }));
  const score = sections.reduce((sum, section) => sum + (section.met ? section.weight : 0), 0);
  return { score, sections };
}
