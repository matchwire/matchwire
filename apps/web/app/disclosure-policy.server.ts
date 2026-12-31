import {
  type DisclosurePolicyRefusalReason,
  DisclosurePolicyRefusedError,
  getDb,
  setDisclosurePolicy,
} from "@matchwire/db";
import type { DisclosurePolicy, DisclosureSubject } from "@matchwire/schema";

/**
 * Server-side access to the person-level disclosure-policy choke (revised ADR-0200). Both
 * `personId` and `actorPersonId` come from the
 * session, never the form — the second defense layer behind the choke's own
 * actor = subject check (ADR-0093). The setter appends one stream row and
 * nothing else, so a change is instant, confirmation-free, and never
 * retroactive by construction.
 */

export type SetDisclosurePolicyResult = { ok: true } | { refused: DisclosurePolicyRefusalReason };

export async function setDisclosurePolicyForPerson(input: {
  personId: string;
  actorPersonId: string;
  subject: DisclosureSubject;
  policy: DisclosurePolicy;
}): Promise<SetDisclosurePolicyResult> {
  try {
    await setDisclosurePolicy(getDb(), input);
    return { ok: true };
  } catch (error) {
    if (error instanceof DisclosurePolicyRefusedError) {
      return { refused: error.reason };
    }
    throw error;
  }
}
