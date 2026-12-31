import { z } from "zod";
import { isLaterEvent } from "./event-order";
import { STRING_SHORT_MAX_LENGTH, URL_MAX_LENGTH } from "./string-limits";

/**
 * Legal-acceptance contracts: the operator-configured terms /
 * privacy documents a person explicitly accepts on the consent face of their
 * first session (creation itself asks for nothing, ADR-0201), and the pure
 * fold that answers "which configured documents has this person accepted,
 * at which version identifier".
 *
 * Vocabulary is deliberately small and closed:
 * - `kind` is the fixed two-document vocabulary (`terms` / `privacy`) — the
 *   env contract (`MW_LEGAL_{TERMS,PRIVACY}_{URL,VERSION}`) has one pair per
 *   kind, so the set cannot grow without a code change.
 * - `version` is an OPAQUE identifier compared by equality only — no date
 *   parsing, no ordering. A revision changes the identifier, which makes
 *   every earlier acceptance stale (the fold reports it as such).
 * - Acceptance events are append-only capture rows (`legal_acceptances`,
 *   ADR-0064 posture); the current state is the pure fold
 *   {@link latestAcceptedVersions} — "no row = not accepted" is the data
 *   guarantee re-consent flows build on.
 */

export const LEGAL_DOCUMENT_KINDS = ["terms", "privacy"] as const;
export const legalDocumentKindSchema = z.enum(LEGAL_DOCUMENT_KINDS);
export type LegalDocumentKind = z.infer<typeof legalDocumentKindSchema>;

/** Which auth realm the acceptance was collected in. */
export const legalAcceptanceRealmSchema = z.enum(["candidate", "staff"]);
export type LegalAcceptanceRealm = z.infer<typeof legalAcceptanceRealmSchema>;

/**
 * How the accepting person entered the ceremony — the audit trail's
 * entrance axis. Every first consent in either realm, and every re-consent,
 * is `revision_consent` (ADR-0202), written by the post-creation
 * interstitial's consent ceremony; `revision_notice` is the same face's
 * acknowledgement of a revision that needs no consent. The creation-time
 * values — the candidate `email` / `social` / `magic_link` and the staff
 * `invite` / `org_signup` — were written by the registration entrances
 * while those carried a consent box; they are no longer written by anything
 * and stay in the vocabulary because the append-only ledger holds rows
 * carrying them (history, never a CHECK narrowed against the past). The
 * row shapes are identical; the entrance alone carries the ceremony's
 * meaning.
 */
export const legalAcceptanceEntranceSchema = z.enum([
  "email",
  "social",
  "magic_link",
  "invite",
  "org_signup",
  "revision_consent",
  "revision_notice",
]);
export type LegalAcceptanceEntrance = z.infer<typeof legalAcceptanceEntranceSchema>;

/**
 * One configured legal document as presented at acceptance time: the opaque
 * version identifier plus the URL the person was shown (kept on the record
 * as evidence of WHAT was linked, not re-derived from later env).
 */
export const acceptedLegalDocumentSchema = z.strictObject({
  kind: legalDocumentKindSchema,
  /** Opaque, non-empty version identifier (env value verbatim). */
  version: z.string().min(1).max(STRING_SHORT_MAX_LENGTH),
  /** The document URL shown at acceptance time. */
  url: z.string().min(1).max(URL_MAX_LENGTH),
});
export type AcceptedLegalDocument = z.infer<typeof acceptedLegalDocumentSchema>;

/** Input of the ONE `legal_acceptances` writer (`recordLegalAcceptance`). */
export const recordLegalAcceptanceInputSchema = z.strictObject({
  /** `persons.id` of the accepting person (resolved to a token by the choke). */
  personId: z.string().max(STRING_SHORT_MAX_LENGTH),
  realm: legalAcceptanceRealmSchema,
  entrance: legalAcceptanceEntranceSchema,
  /** The configured documents accepted in this one ceremony — one row each. */
  documents: z.array(acceptedLegalDocumentSchema).min(1),
});
export type RecordLegalAcceptanceInput = z.infer<typeof recordLegalAcceptanceInputSchema>;

/**
 * The facts of one `legal_acceptances` row that the fold reads. The stored
 * row is the receipt: it also keeps the realm, the entrance and the document
 * URL.
 */
export const legalAcceptanceEventSchema = z.object({
  // Read-side row contract (rows come from our own DB, not user input); the
  // ceilings still ride so a projection can never widen past the write side.
  id: z.string().max(STRING_SHORT_MAX_LENGTH),
  personToken: z.string().max(STRING_SHORT_MAX_LENGTH),
  documentKind: legalDocumentKindSchema,
  documentVersion: z.string().max(STRING_SHORT_MAX_LENGTH),
  occurredAt: z.date(),
  createdAt: z.date(),
});
export type LegalAcceptanceEvent = z.infer<typeof legalAcceptanceEventSchema>;

/** The winning acceptance per document kind. */
export interface LatestLegalAcceptance {
  /** The accepted version identifier (opaque; equality only). */
  version: string;
  /** `legal_acceptances.id` of the winning row. */
  acceptanceRef: string;
  /** When the winning acceptance happened. */
  occurredAt: Date;
}

/**
 * Pure fold: one person's acceptance events → the latest accepted version
 * per document kind. The latest event per kind wins (`occurredAt`, then
 * `createdAt`, then `id` as total tiebreak — permutation-invariant, the
 * `resolveConsentState` grammar). Events must all belong to one person;
 * mixing persons throws so misuse is loud.
 */
export function latestAcceptedVersions(
  events: readonly LegalAcceptanceEvent[],
): ReadonlyMap<LegalDocumentKind, LatestLegalAcceptance> {
  const persons = new Set(events.map((event) => event.personToken));
  if (persons.size > 1) {
    throw new RangeError(
      `latestAcceptedVersions folds ONE person's events; got ${persons.size} person tokens`,
    );
  }
  const latest = new Map<LegalDocumentKind, LegalAcceptanceEvent>();
  for (const event of events) {
    const current = latest.get(event.documentKind);
    if (!current || isLaterEvent(event, current)) {
      latest.set(event.documentKind, event);
    }
  }
  const state = new Map<LegalDocumentKind, LatestLegalAcceptance>();
  for (const [kind, event] of latest) {
    state.set(kind, {
      version: event.documentVersion,
      acceptanceRef: event.id,
      occurredAt: event.occurredAt,
    });
  }
  return state;
}

/** A configured document as the deployment currently pins it. */
export interface ConfiguredLegalDocument {
  kind: LegalDocumentKind;
  /** The current opaque version identifier. */
  version: string;
}

/**
 * Which configured documents the person still needs to accept: never
 * accepted, or accepted under a DIFFERENT identifier (equality only — no
 * ordering is read into the opaque version). "No record = not accepted" is
 * exactly this function returning every configured document for an empty
 * event list — the guarantee the re-consent flow consumes.
 */
export function staleLegalDocuments<T extends ConfiguredLegalDocument>(
  configured: readonly T[],
  events: readonly LegalAcceptanceEvent[],
): T[] {
  // Generic so a caller filtering richer document shapes (kind+version+url,
  // the notice screen) keeps the extra fields through the filter.
  const accepted = latestAcceptedVersions(events);
  return configured.filter((doc) => accepted.get(doc.kind)?.version !== doc.version);
}
