import { z } from "zod";
import { isLaterEvent } from "./event-order";
import {
  type MaterialDisclosurePolicy,
  materialDisclosurePolicySchema,
} from "./material-disclosure";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

/**
 * Use the same disclosure levels and milestones for names and contact channels as for
 * materials, but keep person-level policy separate from per-material events (ADR-0200).
 */

/**
 * What the policy is about. `identity` = the person's name (and with it the
 * full-profile grant, since `full` is the only level above `anonymous`).
 * `email` and `phone` are SEPARATE shareables with separate answer lines
 * (D-006): a shareable's content never grows — a new channel is a
 * new subject, so a number added later can never ride an email-only past
 * share. Value rotation is not addition: the granted thing is "reach me by
 * this channel", and readers always resolve the CURRENT value on `persons`.
 */
export const disclosureSubjectSchema = z
  .enum(["identity", "email", "phone"])
  .describe(
    'Person-level disclosure subject: "identity" (the person\'s name — the whole-profile full grant), "email" (the sign-in email address as contact channel), or "phone" (the verified contact-use phone number). Separate shareables — never bundled.',
  );
export type DisclosureSubject = z.infer<typeof disclosureSubjectSchema>;

/**
 * The contact half of the subject vocabulary — what the contact-share ledger
 * (`contact_share_records`) may carry. `identity` grants live in
 * `consent_records` instead; the two streams never mix.
 */
export const contactSubjectSchema = z
  .enum(["email", "phone"])
  .describe(
    'Contact disclosure subject: "email" or "phone". The contact-share ledger\'s vocabulary — identity grants live in consent_records.',
  );
export type ContactSubject = z.infer<typeof contactSubjectSchema>;

/**
 * The person-level policy reuses the material policy enum verbatim
 * (`private` | `on_match` | `on_scheduling` | `on_interview_passed`).
 * For `identity`, `private` reads "do not answer automatically" — it is not
 * secrecy: the person can still open the pair by their own explicit act.
 */
export const disclosurePolicySchema = materialDisclosurePolicySchema;
export type DisclosurePolicy = MaterialDisclosurePolicy;

/**
 * Before any `policy_set` row, `identity` defaults to `on_match`. Mutual interest
 * triggers name disclosure (ADR-0200), as the job page explains in
 * `search:job.interestedConsequenceMutualOpens`. Contact details default to
 * `on_scheduling` so the company can reach someone who misses an interview (D-007).
 */
export const DISCLOSURE_POLICY_DEFAULTS: Record<DisclosureSubject, DisclosurePolicy> = {
  identity: "on_match",
  email: "on_scheduling",
  phone: "on_scheduling",
};

/**
 * One person-level policy event, camelCase-mirroring a
 * `disclosure_policy_records` row. Every row is a `policy_set` (per-company
 * grant/withdrawal for `identity` already lives in `consent_records` — the
 * two streams compose, never duplicate).
 */
export interface DisclosurePolicyEvent {
  /** `disclosure_policy_records.id`. */
  id: string;
  /** Opaque `subject_token` of the person (never PII). */
  personToken: string;
  subject: DisclosureSubject;
  policy: DisclosurePolicy;
  occurredAt: Date;
  createdAt: Date;
}

/**
 * Pure fold: one person's policy events → per-subject policy. Latest event
 * wins per subject under the shared fold order (permutation-invariant).
 * Subjects with no events are ABSENT — read them through
 * {@link disclosurePolicyFor}, which applies {@link DISCLOSURE_POLICY_DEFAULTS}.
 * Events must all belong to a single person; misuse throws loudly.
 */
export function resolveDisclosurePolicies(
  events: readonly DisclosurePolicyEvent[],
): ReadonlyMap<DisclosureSubject, DisclosurePolicy> {
  const persons = new Set(events.map((event) => event.personToken));
  if (persons.size > 1) {
    throw new RangeError(
      `resolveDisclosurePolicies folds ONE person's events; got ${persons.size} person tokens`,
    );
  }
  const latest = new Map<DisclosureSubject, DisclosurePolicyEvent>();
  for (const event of events) {
    const current = latest.get(event.subject);
    if (!current || isLaterEvent(event, current)) latest.set(event.subject, event);
  }
  return new Map([...latest.entries()].map(([subject, event]) => [subject, event.policy]));
}

/** The subject's folded policy, defaulted when the stream carries no row. */
export function disclosurePolicyFor(
  state: ReadonlyMap<DisclosureSubject, DisclosurePolicy>,
  subject: DisclosureSubject,
): DisclosurePolicy {
  return state.get(subject) ?? DISCLOSURE_POLICY_DEFAULTS[subject];
}

/**
 * Boundary input for the person-level policy choke verb
 * (`setDisclosurePolicy` in `@matchwire/db`) — the ONLY application writer
 * of `disclosure_policy_records`. Ids are plain strings on purpose: garbage /
 * missing ids resolve to the SAME typed refusal inside the choke point (no
 * existence oracle). The choke requires actor = subject (ADR-0093 — the
 * setting is the person's own act); the privacy page passes the session's
 * person as both, and the person's agent passes the MCP-bound person as both
 * (`set_disclosure_policy`).
 */
export const setDisclosurePolicyInputSchema = z.strictObject({
  personId: z.string().max(STRING_SHORT_MAX_LENGTH).describe("persons.id of the subject."),
  actorPersonId: z
    .string()
    .max(STRING_SHORT_MAX_LENGTH)
    .describe("persons.id of the operator — must equal personId (actor = subject, ADR-0093)."),
  subject: disclosureSubjectSchema,
  policy: disclosurePolicySchema,
});
export type SetDisclosurePolicyInput = z.infer<typeof setDisclosurePolicyInputSchema>;

/**
 * What the pair's consent stream says about the name, read for the person's
 * OWN screens (ADR-0200's "copy reads the record before the policy"):
 * `full` — the fold opens the name now; `anonymous` — an active grant
 * keeps the name hidden; `withdrawn` — the stream's latest
 * event is the person's own withdrawal (no `end_trigger`), which the
 * milestone seam never passes over; `none` — nothing recorded, or a
 * clock-written closure the seam re-arms on. `@matchwire/db` reads it
 * (`readIdentityRecordsForPairs`); the vocabulary lives here so a client
 * screen can judge it without the database package.
 */
export type IdentityRecordForPair = "full" | "anonymous" | "withdrawn" | "none";

/**
 * The job page and match card must both warn the person when mutual interest will reveal
 * their name. An existing opening or a manual closure prevents a new opening (D-040).
 */
export function mutualOpensName(policy: DisclosurePolicy, record: IdentityRecordForPair): boolean {
  return policy === "on_match" && record === "none";
}
