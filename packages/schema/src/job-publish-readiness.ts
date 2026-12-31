import { z } from "zod";
import { type JobPosting, jobLocationsOf } from "./job";

/**
 * Statutory publish gate for job postings.
 *
 * Pure and deterministic — no I/O, no clock — so the web editor and job-posting MCP tools expose the IDENTICAL
 * gate by calling this one function. Statutory fields cannot be schema-required (additive-only within a major,
 * and drafts must save half-finished), so requiredness is encoded here, where it legally binds: publication
 * (Employment Security Act Article 5-3 and Ordinance for Enforcement Article 4-2, including the April 2024 amendments).
 * Enforcement lives in the `@matchwire/db` choke points (publish + save-while-published);
 * the UI renders the same items as the publish checklist.
 */

/**
 * Stable item vocabulary, in the order the UI renders them. The MCP and web
 * checklists key off these ids: adding items later is additive, renaming
 * is not.
 */
export const JOB_POSTING_PUBLISH_ITEM_IDS = [
  "work_content",
  "employer_name",
  "wage",
  "job_location_code",
  "place_of_work",
  "place_of_work_change_scope",
  "work_scope_change",
  "contract_period",
  "probation",
  "working_hours",
  "social_insurance",
  "smoking_policy",
] as const;

export type JobPostingPublishItemId = (typeof JOB_POSTING_PUBLISH_ITEM_IDS)[number];

export interface JobPostingPublishItem {
  /** Which statutory (or product-floor) item this is. */
  id: JobPostingPublishItemId;
  /** Whether the item's condition holds for this posting. */
  met: boolean;
}

export interface JobPostingPublishReadiness {
  /** True ⇔ every item is met — the posting may be published. */
  ready: boolean;
  /** Every item with its met/unmet state, so the UI renders the checklist without re-deriving. */
  items: JobPostingPublishItem[];
}

/**
 * Zod mirror of {@link JobPostingPublishReadiness} (ADR-0073): MCP tool
 * `outputSchema`s derive from the canonical contract instead of
 * hand-rolling the shape. The compile-time assertions below keep the schema
 * and the interface from drifting apart.
 */
export const jobPostingPublishReadinessSchema = z
  .strictObject({
    ready: z.boolean().describe("True ⇔ every item is met — the posting may be published."),
    items: z
      .array(
        z.strictObject({
          id: z
            .enum(JOB_POSTING_PUBLISH_ITEM_IDS)
            .describe("Publication requirement being checked."),
          met: z.boolean().describe("Whether the item's condition holds for this posting."),
        }),
      )
      .describe("Every publish item with its met/unmet state, in render order."),
  })
  .describe(
    "Statutory publish readiness of a job posting: the Employment Security Act Article 5-3 disclosure items (plus the job_location_code product floor) each met or unmet.",
  );

// Compile-time drift locks: the schema's inferred type and the hand-written
// interface must stay mutually assignable (either direction breaking fails
// `pnpm typecheck`).
type _SchemaMatchesInterface =
  z.infer<typeof jobPostingPublishReadinessSchema> extends JobPostingPublishReadiness
    ? true
    : never;
type _InterfaceMatchesSchema =
  JobPostingPublishReadiness extends z.infer<typeof jobPostingPublishReadinessSchema>
    ? true
    : never;
const _readinessDriftLock: [_SchemaMatchesInterface, _InterfaceMatchesSchema] = [true, true];
void _readinessDriftLock;

interface ItemRule {
  id: JobPostingPublishItemId;
  met(posting: JobPosting): boolean;
}

const wageMet = (p: JobPosting) =>
  p.baseSalary !== undefined && (p.baseSalary.min !== undefined || p.baseSalary.max !== undefined);
// Contract period — a fixed-term contract must also state its renewal criteria (2024-04).
const contractPeriodMet = (p: JobPosting) => {
  const contractPeriod = p.laborConditions?.contractPeriod;
  if (contractPeriod === undefined) return false;
  return contractPeriod.type !== "fixed_term" || contractPeriod.renewalCriteria !== undefined;
};
// Probation — when present, its period and conditions must be stated.
const probationMet = (p: JobPosting) => {
  const probation = p.laborConditions?.probation;
  if (probation === undefined) return false;
  return !probation.exists || probation.detail !== undefined;
};

/** The locked item table. Schema-guaranteed items are listed so the UI renders the full statutory checklist. */
const RULES: readonly ItemRule[] = [
  // Job description — schema-guaranteed non-empty; listed for the UI.
  { id: "work_content", met: (p) => p.description.length > 0 },
  // Recruiting entity name — schema-guaranteed non-empty; listed for the UI.
  { id: "employer_name", met: (p) => p.hiringOrganization.name.length > 0 },
  // Compensation — a base salary with at least one bound.
  { id: "wage", met: wageMet },
  // Product floor (non-statutory): matching needs the machine-readable
  // location codes — the read-through list, so a jobLocations-only posting
  // (multi-site or whole-country) meets the floor without the legacy mirror.
  { id: "job_location_code", met: (p) => jobLocationsOf(p).length > 0 },
  // Place of employment (immediately after employment).
  { id: "place_of_work", met: (p) => p.laborConditions?.placeOfWork !== undefined },
  // Scope of change in work location (2024-04).
  {
    id: "place_of_work_change_scope",
    met: (p) => p.laborConditions?.placeOfWorkChangeScope !== undefined,
  },
  // Scope of change in work to be undertaken (2024-04).
  { id: "work_scope_change", met: (p) => p.laborConditions?.workScopeChange !== undefined },
  { id: "contract_period", met: contractPeriodMet },
  { id: "probation", met: probationMet },
  { id: "working_hours", met: (p) => p.laborConditions?.workingHours !== undefined },
  // Applicable insurance — the FIELD must be present; an empty array ("none apply") counts as met.
  { id: "social_insurance", met: (p) => p.laborConditions?.socialInsurance !== undefined },
  // Measures to prevent passive smoking.
  { id: "smoking_policy", met: (p) => p.laborConditions?.smokingPolicy !== undefined },
];

/**
 * Evaluate the statutory publish gate for a canonical posting. The caller is
 * expected to pass a PARSED {@link JobPosting} (this function never
 * validates); `ready` ⇔ every item met.
 */
export function jobPostingPublishReadiness(posting: JobPosting): JobPostingPublishReadiness {
  const items = RULES.map(({ id, met }) => ({ id, met: met(posting) }));
  return { ready: items.every((item) => item.met), items };
}
