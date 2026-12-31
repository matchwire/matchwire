import { z } from "zod";
import { type JobPosting, jobLocationsOf } from "./job";
import { JOB_EXTERNAL_PUBLICATION_POLICY_VERSION } from "./job-external-publication";
import { type JobPostingPublishItemId, jobPostingPublishReadiness } from "./job-publish-readiness";

/**
 * External-publication readiness of a job posting — the pure sibling of the
 * market publish gate (ADR-0082).
 *
 * Market publication (the twelve statutory items of `jobPostingPublishReadiness`)
 * and internet publication are separate facts: a posting the market may show
 * is not yet one a recruiting entity may put on the open internet, where the
 * Employment Security Act's recruiting-entity disclosure (MHLW notice
 * 001358742: name, address, contact, work content, place of work and wages)
 * binds the publishing party. This function judges that second bar over the
 * same all-optional canonical contract, the same way: pure, deterministic,
 * no I/O, no clock, so the employer editor's checklist, the job-posting MCP
 * tools, the public job page's OFF decision and the sitemap's membership
 * test all expose the IDENTICAL judgement by calling this one function.
 *
 * Policy version {@link JOB_EXTERNAL_PUBLICATION_POLICY_VERSION} is the
 * DIRECT-DISPLAY policy for the initial Japan cohort: every item is met by
 * the posting's own content, nothing is answered on enquiry, and every work
 * location is in Japan. An inquiry-response policy or another jurisdiction's
 * mapping is a NEW policy version with its own item table — this table only
 * grows additively within version 1 (ids are never renamed).
 *
 * Unlike the market gate, NO write choke enforces this readiness: permission
 * (grant/withdraw), posting content and lifecycle are independent OFF
 * switches, and a posting that falls short is judged short at READ time —
 * the external face stays off, so a disclosure missing the six items never
 * happens. Granting stores permission only (ADR-0082).
 */

/**
 * The table below is the direct-display table of policy version 1 — the same
 * series the permission row's `policyVersion` names, so a reader can tell
 * which table judged a posting from the permission it holds.
 */
const _policyVersionOfThisTable: 1 = JOB_EXTERNAL_PUBLICATION_POLICY_VERSION;
void _policyVersionOfThisTable;

/**
 * Stable item vocabulary, in the order the UI renders them. The first six are
 * the MHLW notice's recruiting-entity disclosure items; the last is the
 * initial JP-cohort condition. Adding items later is additive, renaming is
 * not.
 */
export const JOB_EXTERNAL_PUBLICATION_ITEM_IDS = [
  "employer_name",
  "employer_address",
  "employer_contact",
  "work_content",
  "place_of_work",
  "wage",
  "japan_work_location",
] as const;

export type JobExternalPublicationItemId = (typeof JOB_EXTERNAL_PUBLICATION_ITEM_IDS)[number];

export interface JobExternalPublicationItem {
  /** Which disclosure (or cohort) item this is. */
  id: JobExternalPublicationItemId;
  /** Whether the item's condition holds for this posting. */
  met: boolean;
}

export interface JobExternalPublicationReadiness {
  /** True ⇔ every item is met — the posting's content may be published externally. */
  ready: boolean;
  /** Every item with its met/unmet state, so the UI renders the checklist without re-deriving. */
  items: JobExternalPublicationItem[];
}

/**
 * Zod mirror of {@link JobExternalPublicationReadiness} (ADR-0073): MCP tool
 * `outputSchema`s derive from the canonical contract instead of
 * hand-rolling the shape. The compile-time assertions below keep the schema
 * and the interface from drifting apart.
 */
export const jobExternalPublicationReadinessSchema = z
  .strictObject({
    ready: z
      .boolean()
      .describe("True ⇔ every item is met — the posting's content may be published externally."),
    items: z
      .array(
        z.strictObject({
          id: z
            .enum(JOB_EXTERNAL_PUBLICATION_ITEM_IDS)
            .describe("Which recruiting organization detail this check covers."),
          met: z.boolean().describe("Whether the item's condition holds for this posting."),
        }),
      )
      .describe("Every external-publication item with its met/unmet state, in render order."),
  })
  .describe(
    "External-publication readiness of a job posting (direct-display policy version 1): the recruiting entity's six disclosure items plus the Japan work-location condition, each met or unmet. Independent of the market publish gate and of the stored permission.",
  );

// Compile-time drift locks: the schema's inferred type and the hand-written
// interface must stay mutually assignable (either direction breaking fails
// `pnpm typecheck`).
type _SchemaMatchesInterface =
  z.infer<typeof jobExternalPublicationReadinessSchema> extends JobExternalPublicationReadiness
    ? true
    : never;
type _InterfaceMatchesSchema =
  JobExternalPublicationReadiness extends z.infer<typeof jobExternalPublicationReadinessSchema>
    ? true
    : never;
const _readinessDriftLock: [_SchemaMatchesInterface, _InterfaceMatchesSchema] = [true, true];
void _readinessDriftLock;

/**
 * The four items the market gate already judges. Their conditions exist
 * exactly once, in `job-publish-readiness.ts`; this table READS the market
 * gate's result by the same id, so the two gates can never disagree about
 * what a stated wage or a stated place of work is. The id type is the
 * INTERSECTION of both vocabularies: renaming a shared id on either side
 * fails `pnpm typecheck` here, before any test runs.
 */
type SharedItemId = JobPostingPublishItemId & JobExternalPublicationItemId;

type MarketItems = ReadonlyMap<JobPostingPublishItemId, boolean>;

interface ItemRule {
  id: JobExternalPublicationItemId;
  met(posting: JobPosting, market: MarketItems): boolean;
}

const sharedRule = (id: SharedItemId): ItemRule => ({
  id,
  met: (_posting, market) => market.get(id) === true,
});

// Initial JP cohort: at least one work location, and every entry is Japan —
// the whole country ("JP") or one of its prefectures ("JP-13"). A mixed list
// is not in the cohort; a posting stating no location at all cannot be read
// as a Japanese one.
const japanWorkLocationMet = (posting: JobPosting) => {
  const locations = jobLocationsOf(posting);
  return (
    locations.length > 0 &&
    locations.every((location) => location === "JP" || location.startsWith("JP-"))
  );
};

/** The locked item table, in render order. */
const RULES: readonly ItemRule[] = [
  sharedRule("employer_name"),
  // Address of the recruiting entity — the dedicated one-line posting field.
  { id: "employer_address", met: (p) => p.hiringOrganization.address !== undefined },
  // Contact — the contact schema guarantees at least one channel when present.
  { id: "employer_contact", met: (p) => p.contact !== undefined },
  sharedRule("work_content"),
  sharedRule("place_of_work"),
  sharedRule("wage"),
  { id: "japan_work_location", met: japanWorkLocationMet },
];

/**
 * Evaluate the external-publication readiness of a canonical posting. The
 * caller passes a PARSED {@link JobPosting} (this function never validates);
 * `ready` ⇔ every item met. Reads the market gate once for the shared items
 * and touches no permission row, no clock and no choke.
 */
export function jobExternalPublicationReadiness(
  posting: JobPosting,
): JobExternalPublicationReadiness {
  const market: MarketItems = new Map(
    jobPostingPublishReadiness(posting).items.map((item) => [item.id, item.met]),
  );
  const items = RULES.map(({ id, met }) => ({ id, met: met(posting, market) }));
  return { ready: items.every((item) => item.met), items };
}
