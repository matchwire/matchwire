import {
  anonymousHandleOf,
  type CandidateIdentityDecision,
  type ConsentEvent,
  type DisclosureContext,
  resolveCandidateIdentity,
  resolveConsentState,
} from "@matchwire/schema";
import { and, eq, inArray } from "drizzle-orm";
import { toConsentEvent } from "./consent";
import { consentRecords, persons } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The read half of the staged-disclosure boundary (ADR-0200): resolve, for
 * ONE viewing organization, the identity level it holds over each of a set
 * of persons. Every employer-facing surface that denormalizes a candidate's
 * name or document resolves it here and renders the fold's answer — full
 * only under an active `full` grant, the anonymous arm otherwise (no grant,
 * an `anonymous` grant, a later withdrawal). Reads write nothing: the grant
 * row itself is the demonstrable record, and a list render is a projection,
 * not a boundary-crossing event (`disclosure_events` stays with its
 * registered writers).
 *
 * Keyed on `person_token` — the same key the consent stream binds
 * (ADR-0067). Tokens absent from the stream resolve to the anonymous arm, so
 * every input token is present in the returned map and callers read it
 * uniformly.
 */
export async function resolveCandidateIdentities(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  personTokens: readonly string[],
): Promise<Map<string, CandidateIdentityDecision>> {
  const decisions = new Map<string, CandidateIdentityDecision>();
  const unique = [...new Set(personTokens)];
  for (const token of unique) {
    decisions.set(token, { level: "anonymous" });
  }
  if (unique.length === 0) return decisions;
  const rows = await withTransaction(db, async (tx) =>
    tx
      .select()
      .from(consentRecords)
      .where(
        and(
          inArray(consentRecords.personToken, unique),
          eq(consentRecords.granteeOrganizationId, context.organizationId),
        ),
      ),
  );
  const eventsByToken = new Map<string, ConsentEvent[]>();
  for (const row of rows) {
    const events = eventsByToken.get(row.personToken) ?? [];
    events.push(toConsentEvent(row));
    eventsByToken.set(row.personToken, events);
  }
  for (const [token, events] of eventsByToken) {
    const state = resolveConsentState(events);
    decisions.set(token, resolveCandidateIdentity(state, context.organizationId));
  }
  return decisions;
}

/**
 * The single-person convenience over {@link resolveCandidateIdentities} —
 * the shape a detail panel asks in.
 */
export async function resolveCandidateIdentityForOrganization(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  personToken: string,
): Promise<CandidateIdentityDecision> {
  const decisions = await resolveCandidateIdentities(db, context, [personToken]);
  return decisions.get(personToken) ?? { level: "anonymous" };
}

/**
 * {@link resolveCandidateIdentities} keyed by `persons.id` — the shape the
 * denormalizing list reads hold. Ids that resolve to no person still land in
 * the map as the anonymous arm (fail closed), so callers read uniformly.
 */
export async function resolveCandidateIdentitiesByPersonIds(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  personIds: readonly string[],
): Promise<Map<string, CandidateIdentityDecision>> {
  const decisions = new Map<string, CandidateIdentityDecision>();
  const unique = [...new Set(personIds)];
  for (const id of unique) {
    decisions.set(id, { level: "anonymous" });
  }
  if (unique.length === 0) return decisions;
  await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({ id: persons.id, subjectToken: persons.subjectToken })
      .from(persons)
      .where(inArray(persons.id, unique));
    const byToken = await resolveCandidateIdentities(tx, context, [
      ...rows.map((row) => row.subjectToken),
    ]);
    for (const row of rows) {
      decisions.set(row.id, byToken.get(row.subjectToken) ?? { level: "anonymous" });
    }
  });
  return decisions;
}

/**
 * The one value-level projection every name-denormalizing employer list
 * applies (ADR-0200): the identified arm keeps the person's display name,
 * the anonymous arm renders the stable pseudonymous handle instead — the
 * real name never rides a read the fold has not opened.
 */
export function candidateDisplayName(
  decision: CandidateIdentityDecision | undefined,
  personId: string,
  name: string,
): string {
  return decision?.level === "full" ? name : anonymousHandleOf(personId);
}
