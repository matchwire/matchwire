import { z } from "zod";
import { writtenBy } from "./text-author";
import { type CandidateProfile, candidateProfileSchema } from "./candidate";
import { isLaterEvent } from "./event-order";
import { EMAIL_MAX_LENGTH } from "./string-limits";

/**
 * Staged-disclosure vocabulary and pure gate functions.
 *
 * REPO-WIDE READ-PATH CONVENTION: every reader of person/job/capture data takes a mandatory {@link
 * DisclosureContext} (the viewer's organization) — the compiler makes an unscoped read unwritable. Any cross-organization
 * surfacing of person data flows through {@link canDisclose}; the consent stream it reads is the crossing's own
 * record. `disclosure_events` holds the disclosures of materials only (ADR-0159). Same-organization reads do NOT log
 * disclosure events (Stage1: visibility within the same organization is implicit; per-item exposure is `impressions`'
 * job). This application-level gate is the always-on layer.
 *
 * Consent is an append-only event stream (`consent_records`), never a mutable flag: withdrawal is a new event,
 * and the current state is the pure fold {@link resolveConsentState} (GDPR Art. 7 demonstrable consent). The
 * level names below are stored in rows from day one — irreversible vocabulary (gate decision, 2026-07-02).
 */

/**
 * Staged visibility levels, strictly ordered: `none` < `anonymous` < `full` (staged disclosure, research 02
 * §3-6).
 */
export const visibilityLevelSchema = z
  .enum(["none", "anonymous", "full"])
  .describe(
    'Staged visibility level, ordered: "none" (existence hidden), "anonymous" (pseudonymous profile: no PII, no basics block), "full" (identity profile including name; authentication email is not profile data).',
  );
export type VisibilityLevel = z.infer<typeof visibilityLevelSchema>;

/** The declared order of {@link visibilityLevelSchema}, lowest first. */
export const VISIBILITY_LEVEL_ORDER = [
  "none",
  "anonymous",
  "full",
] as const satisfies readonly VisibilityLevel[];

export function visibilityAtLeast(level: VisibilityLevel, floor: VisibilityLevel): boolean {
  return VISIBILITY_LEVEL_ORDER.indexOf(level) >= VISIBILITY_LEVEL_ORDER.indexOf(floor);
}

/**
 * `consent_records.kind` — consent is an append-only event stream, never a
 * mutable flag: withdrawal is a new event, current state is a pure fold.
 */
export const consentEventKindSchema = z
  .enum(["granted", "withdrawn"])
  .describe(
    "A grant records the level of access. A withdrawal ends that access. Each change appears separately in the history.",
  );
export type ConsentEventKind = z.infer<typeof consentEventKindSchema>;

/**
 * `consent_records.grant_trigger` — WHY a seam-written grant fired: the
 * pair-milestone event that executed the person's identity disclosure policy
 * (revised ADR-0200). Null on withdrawals and on grants the person
 * wrote by hand; the /privacy record rail reads it so every automatic grant
 * carries its reason. Every grant is the person's consent, because the policy
 * is their own standing answer. Never an input to the fold.
 */
export const identityGrantTriggerSchema = z
  .enum(["application", "mutual_interest", "scheduling", "interview_passed"])
  .describe(
    "Why the name opened. mutual_interest means both parties agreed to talk, scheduling means interview scheduling began and interview_passed means the candidate passed an interview or reached the offer stage. application denotes an application.",
  );
export type IdentityGrantTrigger = z.infer<typeof identityGrantTriggerSchema>;

/**
 * `contact_share_records.grant_trigger` — WHY a contact channel opened
 * toward an organization (ADR-0214): the seam's reach
 * vocabulary above, plus `request` — the person's explicit answer to a
 * per-item share request, the ONE door for a pair the fire points already
 * passed. NOT NULL on that ledger: every row names its reason, so the
 * /privacy record rail derives its sentence from this column alone.
 */
export const contactGrantTriggerSchema = z
  .enum([...identityGrantTriggerSchema.options, "request"])
  .describe(
    "Reason for sharing this contact. request means the person agreed to a request. Other values identify an application, mutual interest, scheduling or passing an interview.",
  );
export type ContactGrantTrigger = z.infer<typeof contactGrantTriggerSchema>;

/**
 * `consent_records.end_trigger` / `material_consent_records.end_trigger` —
 * WHY a seam-written closing row fired: the sharing-end clock's
 * sweep closed the pair after every engagement ended and the grace elapsed.
 * NULL on the person's own explicit withdrawals — the two withdrawal
 * provenances stay distinguishable forever (the record rail words them
 * differently, and the epoch rule re-arms only past clock-written rows).
 * Never an input to the folds.
 */
export const sharingEndTriggerSchema = z
  .enum(["engagement_ended"])
  .describe(
    "engagement_ended means all selections ended and the sharing period expired. Null when the person withdrew access.",
  );
export type SharingEndTrigger = z.infer<typeof sharingEndTriggerSchema>;

/**
 * The stored contact number's ceiling: `+` plus 15 E.164 digits — the
 * `persons_phone_length_check` figure, restated here so the read contract
 * bounds the value the same way the column does.
 */
export const SHARED_PHONE_MAX_LENGTH = 16;

/**
 * The contact values a person's ledger opens toward the reading organization
 * (ADR-0214's reader): only the channels the ledger has a row for AND the
 * person currently holds appear as keys — the current value, never a stored
 * copy. The phone is raw E.164; a display form is the surface's job.
 */
export const sharedContactsSchema = z
  .strictObject({
    email: writtenBy("candidate", z.email().max(EMAIL_MAX_LENGTH))
      .optional()
      .describe(
        "The candidate's sign-in email address, present only when they shared it with this organization.",
      ),
    phone: writtenBy("candidate", z.string().max(SHARED_PHONE_MAX_LENGTH))
      .optional()
      .describe(
        "The candidate's verified contact number in E.164, present only when they shared it with this organization.",
      ),
  })
  .describe(
    "The contact values the candidate shared with this organization — only the shared channels appear; a shared contact does not come back, so a present value stays readable after the engagement ends.",
  );
export type SharedContactsOutput = z.infer<typeof sharedContactsSchema>;

/**
 * The sharing-end grace period: a pair's full grant, material
 * shares, and conversation rooms all close together this many days after the
 * pair's LAST engagement ended (UTC instant arithmetic). Product constant —
 * the UI derives the remaining day count and the concrete end date from the same figure.
 */
export const SHARING_END_GRACE_DAYS = 14;

/**
 * One consent event, camelCase-mirroring a `consent_records` row. The fold
 * ({@link resolveConsentState}) accepts these as plain data.
 */
export interface ConsentEvent {
  /** `consent_records.id` — becomes the decision's `consentRef`. */
  id: string;
  /** Opaque `subject_token` of the person the consent is about (never PII). */
  personToken: string;
  /** The organization being granted (or losing) visibility. */
  granteeOrganizationId: string;
  kind: ConsentEventKind;
  /** The granted level; null/absent on `withdrawn` events. */
  level?: VisibilityLevel | null;
  /** The milestone event that fired a seam-written grant; null/absent otherwise. */
  grantTrigger?: IdentityGrantTrigger | null;
  /** The clock event that fired a seam-written withdrawal; null/absent on explicit acts. */
  endTrigger?: SharingEndTrigger | null;
  occurredAt: Date;
  createdAt: Date;
}

/**
 * A grant must specify a visibility level. Removing visibility requires a withdrawal and
 * cannot carry a level. Require the acting person on both operations. Leave ID resolution
 * to the database so malformed, foreign and missing IDs receive the same refusal.
 */
export const grantConsentInputSchema = z.strictObject({
  personId: z.string().describe("persons.id of the person granting visibility (the subject)."),
  actorPersonId: z
    .string()
    .describe("persons.id of the operator — must equal personId (actor = subject, ADR-0093)."),
  granteeOrganizationId: z.string().describe("The organization being granted visibility."),
  level: z
    .enum(["anonymous", "full"])
    .describe(
      'Granted visibility level — "none" is unrepresentable as a grant (withdraw instead).',
    ),
});
export type GrantConsentInput = z.infer<typeof grantConsentInputSchema>;

/** See {@link grantConsentInputSchema} — strict, so a `level` key is rejected. */
export const withdrawConsentInputSchema = z.strictObject({
  personId: z.string().describe("persons.id of the person withdrawing visibility (the subject)."),
  actorPersonId: z
    .string()
    .describe("persons.id of the operator — must equal personId (actor = subject, ADR-0093)."),
  granteeOrganizationId: z.string().describe("The organization losing visibility."),
});
export type WithdrawConsentInput = z.infer<typeof withdrawConsentInputSchema>;

/** The active grant a consent fold resolves to, per grantee organization. */
export interface ActiveConsentGrant {
  level: VisibilityLevel;
  /** `consent_records.id` of the winning granted event. */
  consentRef: string;
}

/**
 * Active grants for ONE person, keyed by grantee organization id. Grants to
 * different grantee organizations are independent.
 */
export type ConsentState = ReadonlyMap<string, ActiveConsentGrant>;

/**
 * Pure fold: one person's consent events → the active grant per grantee
 * organization. The latest event per `(personToken, granteeOrganizationId)` wins
 * (`occurredAt`, then `createdAt`, then `id` as total tiebreak — so the fold
 * is invariant under permutation of the input). A winning `granted` event
 * yields its level; a winning `withdrawn` clears the grant.
 *
 * Events must all belong to a single person (the state is keyed by grantee
 * organization); passing multiple persons' events throws so misuse is loud.
 */
export function resolveConsentState(events: readonly ConsentEvent[]): ConsentState {
  const persons = new Set(events.map((event) => event.personToken));
  if (persons.size > 1) {
    throw new RangeError(
      `resolveConsentState folds ONE person's events; got ${persons.size} person tokens`,
    );
  }

  const latest = new Map<string, ConsentEvent>();
  for (const event of events) {
    const current = latest.get(event.granteeOrganizationId);
    if (!current || isLaterEvent(event, current)) {
      latest.set(event.granteeOrganizationId, event);
    }
  }

  const state = new Map<string, ActiveConsentGrant>();
  for (const [granteeOrganizationId, event] of latest) {
    if (event.kind === "granted" && event.level != null) {
      state.set(granteeOrganizationId, {
        level: event.level,
        consentRef: event.id,
      });
    }
  }
  return state;
}

/** A disclosure request: may `viewerOrganizationId` see this person at `level`? */
export interface DisclosureRequest {
  /** The organization that owns the person record. */
  ownerOrganizationId: string;
  /** The organization asking to see it. */
  viewerOrganizationId: string;
  level: VisibilityLevel;
}

/**
 * A gate decision. `consentRef` names the consent record that a
 * cross-organization decision rests on.
 */
export interface DisclosureDecision {
  allowed: boolean;
  /** `consent_records.id` of the grant the decision rests on, if any. */
  consentRef?: string;
}

/**
 * THE disclosure gate (pure). Deny by default:
 *
 * - `none` is trivially allowed (nothing is disclosed).
 * - Same organization → allowed up to `full` (inherent in Stage1, but the decision still flows through the gate so the
 *   seam exists).
 * - Cross-organization → allowed iff {@link resolveConsentState} holds an active grant for the viewer organization at
 *   `level` or above; the decision carries the grant's consentRef. No grant → denied, INCLUDING
 *   `anonymous` (even the existence of data in another organization is hidden by default, research 02 §2).
 */
export function canDisclose(request: DisclosureRequest, state: ConsentState): DisclosureDecision {
  if (request.level === "none") {
    return { allowed: true };
  }
  if (request.viewerOrganizationId === request.ownerOrganizationId) {
    return { allowed: true };
  }
  const grant = state.get(request.viewerOrganizationId);
  if (grant && visibilityAtLeast(grant.level, request.level)) {
    return { allowed: true, consentRef: grant.consentRef };
  }
  return { allowed: false };
}

/**
 * The owner seat person-owned data presents to {@link canDisclose}: a person
 * belongs to no organization (ADR-0070), so every organization viewer is
 * cross-organization by construction. The constant is not an id — it exists
 * so the gate's same-organization arm can never fire for person data, and so
 * the full-identity question still flows through the ONE gate instead of a
 * side-channel comparison.
 */
export const PERSON_RECORD_OWNER = "person";

/**
 * What an organization viewer resolves for one person's identity on an
 * employer-facing read surface (ADR-0200). The identified arm alone names the
 * grant that opened it; the anonymous arm is the deny-by-default rendering,
 * not a grant.
 */
export type CandidateIdentityDecision =
  | { level: "full"; consentRef?: string }
  | { level: "anonymous" };

/**
 * Resolve the identity level an organization holds over a person: the
 * consent fold's answer, floored at `anonymous` (ADR-0200). Presence on the
 * surface is the surface's own precondition — the ADR-0134 lists admit a
 * person only out of matching, a pool add, or the person's own act — so
 * `none` is not this vocabulary's job; hiding existence stays with the
 * surfaces that ask {@link canDisclose} directly. Only the FULL question is
 * grant-gated, and it still flows through the gate (owner seat
 * {@link PERSON_RECORD_OWNER}): an active `full` grant opens the identified
 * arm; no grant, an `anonymous` grant, and a later withdrawal all render the
 * anonymous arm — the append-only fold makes withdrawal win with no
 * per-surface exception.
 */
export function resolveCandidateIdentity(
  state: ConsentState,
  viewerOrganizationId: string,
): CandidateIdentityDecision {
  const decision = canDisclose(
    { ownerOrganizationId: PERSON_RECORD_OWNER, viewerOrganizationId, level: "full" },
    state,
  );
  if (decision.allowed) {
    return {
      level: "full",
      ...(decision.consentRef !== undefined && { consentRef: decision.consentRef }),
    };
  }
  return { level: "anonymous" };
}

/**
 * Stable pseudonymous call-name for an anonymous candidate card (ADR-0200):
 * a short base-36 tag derived from `personId` (FNV-1a), so the same person
 * reads as the same handle across every surface and session without a lookup
 * table. It is a display label, never an identifier — `personId` stays the
 * key, so a collision between two handles in one list is tolerable (and at
 * four base-36 characters, not rare enough to promise otherwise).
 * Pure and dependency-free so web, db, and MCP render the identical tag.
 */
export function anonymousHandleOf(personId: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < personId.length; index += 1) {
    hash ^= personId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return (hash % 36 ** 4).toString(36).toUpperCase().padStart(4, "0");
}

/**
 * The pseudonymous candidate profile (`ANONYMOUS_CANDIDATE_PROFILE_SCHEMA_ID`):
 * the canonical `CandidateProfile` minus the `basics` block (the PII
 * compartment), strict at every nesting level. An exported surface — the MCP
 * tools return a candidate at `anonymous` visibility in this shape, so it is
 * snapshot-guarded like every canonical contract (ADR-0065).
 */
export const anonymousCandidateProfileSchema = writtenBy(
  "candidate",
  candidateProfileSchema
    .omit({ basics: true })
    .describe(
      "Candidate profile without the identifying basics section. schemaVersion identifies the format. Unknown fields are rejected at every level.",
    ),
);
export type AnonymousCandidateProfile = z.infer<typeof anonymousCandidateProfileSchema>;

/** `full` → the profile itself (identity). */
export function projectCandidateProfile(profile: CandidateProfile, level: "full"): CandidateProfile;
/** `anonymous` → the profile minus its `basics` (PII) block. */
export function projectCandidateProfile(
  profile: CandidateProfile,
  level: "anonymous",
): AnonymousCandidateProfile;
/** `none` → `undefined` (existence hidden). */
export function projectCandidateProfile(profile: CandidateProfile, level: "none"): undefined;
export function projectCandidateProfile(
  profile: CandidateProfile,
  level: VisibilityLevel,
): CandidateProfile | AnonymousCandidateProfile | undefined;
/**
 * Pure whole-profile projection to a visibility level. Per-claim-path
 * selective disclosure is a future additive layer (`claimPathSchema` exists);
 * Stage1 disclosure is whole-profile stages only.
 */
export function projectCandidateProfile(
  profile: CandidateProfile,
  level: VisibilityLevel,
): CandidateProfile | AnonymousCandidateProfile | undefined {
  if (level === "none") return undefined;
  if (level === "full") return profile;
  const { basics: _basics, ...anonymous } = profile;
  return anonymous;
}

/** `full` → the snippet itself (identity). */
export function projectSnippet(snippet: string, level: "full"): string;
/** `anonymous` → `undefined` (hidden — never partially disclosed). */
export function projectSnippet(snippet: string, level: "anonymous"): undefined;
/** `none` → `undefined` (existence hidden). */
export function projectSnippet(snippet: string, level: "none"): undefined;
export function projectSnippet(snippet: string, level: VisibilityLevel): string | undefined;
/**
 * Hide entire snippets below full visibility. Free text may contain identifying details
 * anywhere, even after structured fields have been removed. If text is the hit itself,
 * omit the hit instead of returning an empty result (ADR-0067).
 */
export function projectSnippet(snippet: string, level: VisibilityLevel): string | undefined {
  return level === "full" ? snippet : undefined;
}

/**
 * The four intent fields (ADR-0084's vocabulary) that must never ride
 * embedded in a profile document served to a non-self viewer (ADR-0117):
 * intent reaches a viewer only as the intent gate's separate output.
 */
export const INTENT_FIELD_KEYS = [
  "mobility",
  "sideJobDesire",
  "availability",
  "openToWork",
] as const satisfies readonly (keyof CandidateProfile)[];
export type IntentFieldKey = (typeof INTENT_FIELD_KEYS)[number];

/** A profile document with the four intent fields structurally absent (ADR-0117). */
export type IntentStripped<T> = Omit<T, IntentFieldKey>;

/**
 * Strip embedded intent from the projected profile so viewers can receive it only through
 * the separate viewer-specific check. Desired conditions remain visible according to the
 * profile projection (ADR-0117).
 */
export function stripIntentFields<T extends Partial<Pick<CandidateProfile, IntentFieldKey>>>(
  document: T,
): IntentStripped<T> {
  const stripped: Record<string, unknown> = { ...document };
  for (const key of INTENT_FIELD_KEYS) {
    delete stripped[key];
  }
  return stripped as IntentStripped<T>;
}

/**
 * The ONE object every reader of person/job/capture data must take (the
 * repo-wide read-path convention — see the module doc).
 */
export interface DisclosureContext {
  /** The VIEWER's organization (`organizations.id`) — whose eyes the read is through. */
  organizationId: string;
}

/**
 * The authenticated caller identity at the MCP/HTTP boundary (ADR-0073): a
 * `DisclosureContext` widened with the caller's viewer identity.
 * Readers keep taking `DisclosureContext`; only the boundary and
 * exposure-logging call sites such as impressions need the wider type. Both
 * fields come from ONE resolved `api_credentials` row — never from separate
 * sources.
 */
export interface ViewerContext extends DisclosureContext {
  /** The caller's `subject_token` — what impressions/disclosure attribution record. */
  viewerToken: string;
}

/**
 * The authenticated caller BEFORE any organization is assumed of them: an
 * attribution identity that always exists, plus an organization that exists
 * only on the employer face. A candidate belongs to no organization
 * (ADR-0070), so this is the widest honest shape a resolved credential has —
 * and deliberately NOT a supertype of {@link ViewerContext} by accident:
 * `organizationId?: string` fails to satisfy {@link DisclosureContext}, so a
 * caller cannot be handed to an organization-narrowed read without first
 * passing a named choke that states why an organization is there
 * (`employerViewer`, `@matchwire/mcp`).
 *
 * Deliberately optional-on-a-fact, next door to the DISCRIMINATED
 * `PersonRecordViewer` (`person-record-visibility.ts`) — two different
 * jurisdictions, not a drifted convention. The discriminant governs a read
 * seam's ARGUMENT, where a forgotten narrowing and an impossible one must not
 * look alike in a diff. This governs a RESOLVED FACT: whether the path that
 * authenticated this caller had an organization at all. `undefined` here is a
 * measurement, never an omission — and an omission cannot compile, because
 * the choke is the only way onward.
 */
export interface CallerContext {
  /** The caller's `subject_token` — what impressions/disclosure attribution record. */
  viewerToken: string;
  /** The caller's organization (`organizations.id`) — present on the employer face only. */
  organizationId?: string;
}
