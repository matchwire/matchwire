import { z } from "zod";
import type { SharingEndTrigger, VisibilityLevel } from "./disclosure";
import { isLaterEvent } from "./event-order";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

/**
 * Per-material staged-disclosure vocabulary (ADR-0159) — the additive
 * per-claim-path layer ADR-0067 reserved, applied only to candidate-held
 * stored originals (`MATERIAL_DISCLOSURE_SOURCE_KINDS`). URL import rows are
 * public coordinates and disclose only through reviewed profile links.
 *
 * The whole-profile gate stays untouched: `none < anonymous < full` is the
 * only visibility vocabulary, and the material gate only ever NARROWS under
 * `canDisclose(full)` (the intent-gate composition discipline). Material
 * consent is its own append-only event stream (`material_consent_records`),
 * never a mutable flag and never mixed into the whole-profile
 * `consent_records` grammar; the names below are stored in rows from day one
 * — irreversible vocabulary.
 */

/**
 * The policy selects future events that can record a grant. Access still
 * requires both that grant and a full profile.
 */
export const materialDisclosurePolicySchema = z
  .enum(["private", "on_match", "on_scheduling", "on_interview_passed"])
  .describe(
    'Automatic sharing starts at mutual interest ("on_match"), interview scheduling ("on_scheduling") or a passed interview ("on_interview_passed"). A future event at or beyond that stage can grant access without a request if the company can see the full profile including the name and no explicit stop stands. "private" (default) disables automatic grants only.',
  );
export type MaterialDisclosurePolicy = z.infer<typeof materialDisclosurePolicySchema>;

/** The policy a material has before any `policy_set` event: closed to all. */
export const MATERIAL_DISCLOSURE_POLICY_DEFAULT = "private" satisfies MaterialDisclosurePolicy;

/**
 * Selection milestones a company×person pair can reach, in pipeline order.
 * Reach describes history. The latest grants and withdrawals determine access.
 */
export const materialMilestoneSchema = z
  .enum(["match", "scheduling", "interview_passed"])
  .describe(
    "Furthest stage reached with the company. match means mutual interest or selection, scheduling means an interview was proposed and interview_passed means the candidate passed or reached an offer. Later changes do not undo these milestones.",
  );
export type MaterialMilestone = z.infer<typeof materialMilestoneSchema>;

/**
 * How far a pair has come: `none`, or the furthest reached milestone.
 * The resolver output vocabulary (`resolveMaterialMilestone` in
 * `@matchwire/db`).
 */
export type MaterialMilestoneReach = "none" | MaterialMilestone;

/** The declared order of {@link MaterialMilestoneReach}, lowest first. */
export const MATERIAL_MILESTONE_REACH_ORDER = [
  "none",
  "match",
  "scheduling",
  "interview_passed",
] as const satisfies readonly MaterialMilestoneReach[];

/** Pure predicate: has `reached` come at least as far as `floor`? */
export function milestoneReachAtLeast(
  reached: MaterialMilestoneReach,
  floor: MaterialMilestone,
): boolean {
  return (
    MATERIAL_MILESTONE_REACH_ORDER.indexOf(reached) >= MATERIAL_MILESTONE_REACH_ORDER.indexOf(floor)
  );
}

/**
 * The milestone a policy waits for — `null` for `private`, which never
 * auto-opens (explicit per-company grants remain the only door).
 */
export function policyMilestone(policy: MaterialDisclosurePolicy): MaterialMilestone | null {
  switch (policy) {
    case "private":
      return null;
    case "on_match":
      return "match";
    case "on_scheduling":
      return "scheduling";
    case "on_interview_passed":
      return "interview_passed";
  }
}

/**
 * Both explicit decisions and automatic changes append consent records.
 */
export const materialConsentEventKindSchema = z
  .enum(["policy_set", "company_granted", "company_withdrawn"])
  .describe(
    "Change in sharing. policy_set carries the policy. company_granted and company_withdrawn name the company that gained or lost access.",
  );
export type MaterialConsentEventKind = z.infer<typeof materialConsentEventKindSchema>;

/**
 * `disclosure_events.material_action` — what happened to a material across
 * the organization boundary: it was `opened` (access began — by milestone
 * auto-open or explicit grant), `viewed`, or `downloaded`. Present iff
 * `material_id` is present; whole-profile disclosure rows carry neither.
 */
export const materialDisclosureActionSchema = z
  .enum(["opened", "viewed", "downloaded"])
  .describe(
    'Material disclosure action: "opened" (access to the material began), "viewed" (the company viewed it), "downloaded" (the company downloaded it). Rides disclosure_events beside material_id.',
  );
export type MaterialDisclosureAction = z.infer<typeof materialDisclosureActionSchema>;

/**
 * One material consent event, camelCase-mirroring a `material_consent_records`
 * row. The fold (`resolveMaterialConsentState`) accepts these as plain data.
 * The table's CHECKs hold which kind carries a policy, an organization or an
 * end trigger.
 */
export interface MaterialConsentEvent {
  /** `material_consent_records.id`. */
  id: string;
  /** Opaque `subject_token` of the material's owner (never PII). */
  personToken: string;
  /** The material (`profile_import_sources.id`) — FK-less opaque ref; a deleted material's events survive unlinkably. */
  materialId: string;
  kind: MaterialConsentEventKind;
  /** The set policy; present iff kind is `policy_set`. */
  policy?: MaterialDisclosurePolicy | null;
  /** The granted/withdrawn organization; present iff kind is not `policy_set`. */
  granteeOrganizationId?: string | null;
  /** The clock event that fired a seam-written withdrawal; null/absent on explicit acts. */
  endTrigger?: SharingEndTrigger | null;
  occurredAt: Date;
  createdAt: Date;
}

/**
 * Boundary inputs for the material consent choke verbs
 * (`setMaterialDisclosurePolicy` / `grantMaterialShare` /
 * `withdrawMaterialShare` in `@matchwire/db`) — the ONLY application writers
 * of `material_consent_records`. Ids are plain strings on purpose: garbage /
 * foreign / missing ids all resolve to the SAME typed refusal inside the
 * choke point (no existence oracle), never a ZodError. `actorPersonId` names
 * the operator: the choke point requires actor = subject (ADR-0093 — consent
 * changes are the person's own act), refusing mismatches with `not_self`
 * before touching the DB. A caller satisfies it by passing the subject as
 * the actor — the privacy page from its session, a persona-bound MCP tool
 * from its binding (`docs/product-canon.md` §2).
 */
export const setMaterialDisclosurePolicyInputSchema = z.strictObject({
  personId: z
    .string()
    .max(STRING_SHORT_MAX_LENGTH)
    .describe("persons.id of the material's owner (the subject)."),
  actorPersonId: z
    .string()
    .max(STRING_SHORT_MAX_LENGTH)
    .describe("persons.id of the operator — must equal personId (actor = subject, ADR-0093)."),
  materialId: z
    .string()
    .max(STRING_SHORT_MAX_LENGTH)
    .describe("profile_import_sources.id of the material."),
  policy: materialDisclosurePolicySchema,
});
export type SetMaterialDisclosurePolicyInput = z.infer<
  typeof setMaterialDisclosurePolicyInputSchema
>;

/** See {@link setMaterialDisclosurePolicyInputSchema}. */
export const materialShareInputSchema = z.strictObject({
  personId: z
    .string()
    .max(STRING_SHORT_MAX_LENGTH)
    .describe("persons.id of the material's owner (the subject)."),
  actorPersonId: z
    .string()
    .max(STRING_SHORT_MAX_LENGTH)
    .describe("persons.id of the operator — must equal personId (actor = subject, ADR-0093)."),
  materialId: z
    .string()
    .max(STRING_SHORT_MAX_LENGTH)
    .describe("profile_import_sources.id of the material."),
  granteeOrganizationId: z
    .string()
    .max(STRING_SHORT_MAX_LENGTH)
    .describe("The organization being granted (or losing) access to the material."),
});
export type MaterialShareInput = z.infer<typeof materialShareInputSchema>;

/** The folded per-company share state of one material. */
export type MaterialCompanyShareState = "granted" | "withdrawn";

/** The folded state of ONE material: its policy plus per-company explicit shares. */
export interface MaterialConsentMaterialState {
  /** The latest `policy_set` policy; {@link MATERIAL_DISCLOSURE_POLICY_DEFAULT} when none exists. */
  policy: MaterialDisclosurePolicy;
  /** Latest explicit share state per grantee organization id. */
  companies: ReadonlyMap<string, MaterialCompanyShareState>;
}

/**
 * Folded material consent for ONE person, keyed by material id. Materials
 * with no events resolve to the default state (policy `private`, no
 * companies) by simply being absent.
 */
export type MaterialConsentState = ReadonlyMap<string, MaterialConsentMaterialState>;

/** The default state a material has before any consent event. */
export function defaultMaterialConsentMaterialState(): MaterialConsentMaterialState {
  return { policy: MATERIAL_DISCLOSURE_POLICY_DEFAULT, companies: new Map() };
}

/**
 * Pure fold: one person's material consent events → per-material state.
 * Within each axis — a material's policy, and a material×company share —
 * the latest event wins (`occurredAt`, then `createdAt`, then `id` as total
 * tiebreak — so the fold is invariant under permutation of the input, the
 * `resolveConsentState` grammar). Events must all belong to a single person;
 * passing multiple persons' events throws so misuse is loud.
 */
export function resolveMaterialConsentState(
  events: readonly MaterialConsentEvent[],
): MaterialConsentState {
  const persons = new Set(events.map((event) => event.personToken));
  if (persons.size > 1) {
    throw new RangeError(
      `resolveMaterialConsentState folds ONE person's events; got ${persons.size} person tokens`,
    );
  }

  const latestPolicy = new Map<string, MaterialConsentEvent>();
  const latestShare = new Map<string, MaterialConsentEvent>();
  for (const event of events) {
    if (event.kind === "policy_set") {
      const current = latestPolicy.get(event.materialId);
      if (!current || isLaterEvent(event, current)) latestPolicy.set(event.materialId, event);
    }
  }
  for (const event of events) {
    if (!(event.kind === "policy_set")) {
      if (event.granteeOrganizationId != null) {
        const key = `${event.materialId} ${event.granteeOrganizationId}`;
        const current = latestShare.get(key);
        if (!current || isLaterEvent(event, current)) latestShare.set(key, event);
      }
    }
  }

  const state = new Map<
    string,
    { policy: MaterialDisclosurePolicy; companies: Map<string, MaterialCompanyShareState> }
  >();
  const materialState = (materialId: string) => {
    let entry = state.get(materialId);
    if (entry === undefined) {
      entry = { policy: MATERIAL_DISCLOSURE_POLICY_DEFAULT, companies: new Map() };
      state.set(materialId, entry);
    }
    return entry;
  };
  for (const [materialId, event] of latestPolicy) {
    if (event.policy != null) materialState(materialId).policy = event.policy;
  }
  for (const [key, event] of latestShare) {
    const materialId = key.slice(0, key.indexOf(" "));
    if (materialId !== "" && event.granteeOrganizationId != null) {
      materialState(materialId).companies.set(
        event.granteeOrganizationId,
        event.kind === "company_granted" ? "granted" : "withdrawn",
      );
    }
  }
  return state;
}

/** A material disclosure request: may the viewer see this material? */
export interface MaterialDisclosureRequest {
  /**
   * The viewer organization's WHOLE-PROFILE visibility level for the person
   * (the `canDisclose` decision) — a REQUIRED input: below `full` the
   * material gate is closed for every other input, so an anonymous-stage
   * company can never reach identity through a material (ADR-0159).
   */
  level: VisibilityLevel;
  /** The folded explicit share state toward the viewer, if any. */
  companyState: MaterialCompanyShareState | undefined;
}

/** A material gate decision. */
export interface MaterialDisclosureDecision {
  open: boolean;
}

/**
 * THE material gate (pure, ADR-0159). Only ever NARROWS under the
 * whole-profile gate: open ⇔ `level` is `full` AND a `granted` share stands
 * in the fold. The gate reads RECORDED openings only — never the policy or
 * the pair's milestone: a policy names what future milestone FIRE POINTS may
 * open (the `recordMaterialAutoOpens` arm writes the `company_granted` row
 * at that instant), so changing a policy is never retroactive in either
 * direction — a loosening opens nothing already-reached, a narrowing closes
 * nothing already-opened (`withdrawMaterialShare` is the closing verb).
 * `policyMilestone`/`milestoneReachAtLeast` remain the arm's and the
 * forecast surfaces' vocabulary, not the gate's. Material existence is the
 * caller's precondition — the choke reads compose this gate over existing
 * rows only.
 */
export function canDiscloseMaterial(
  request: MaterialDisclosureRequest,
): MaterialDisclosureDecision {
  if (request.level !== "full") return { open: false };
  if (request.companyState === "granted") return { open: true };
  return { open: false };
}
