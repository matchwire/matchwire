import {
  getDb,
  grantStandingDelegation,
  listStandingDelegations,
  revokeStandingDelegation,
} from "@matchwire/db";

/**
 * Server-side delegation access for the candidate realm (ADR-0109/0077): grant/revoke are HUMAN-UI-ONLY verbs —
 * no MCP tool exists, so this module and the choke points it wraps are the ONLY delegation writers. The person
 * is always the SESSION person, resolved server-side by the route action (`requireCandidateSession`), never a
 * form value. The one thing a person can leave to matchwire (`docs/product-canon.md` §5) is
 * answering proposed interview slots inside the availability they registered, carried by matchwire's own
 * coordinator — so the ledger is that single on/off state; the person reads no per-slot history here (the
 * attribution rows stay in `delegation_consumptions` for the connected AI's patrol digest). A connected AI
 * holds no standing delegation: its reach is the OAuth scopes granted when it was connected.
 */

/** The ledger read: whether the slots delegation is on. */
export interface DelegationLedger {
  enabled: boolean;
}

export async function loadDelegationLedger(personId: string): Promise<DelegationLedger> {
  const state = await listStandingDelegations(getDb(), personId);
  return { enabled: state.slots };
}

/** Turn the slots delegation on or off — both idempotent at the choke point. */
export async function saveDelegationForPerson(input: {
  personId: string;
  enabled: boolean;
}): Promise<{ ok: true }> {
  const ref = { personId: input.personId, verb: "slots" as const };
  if (input.enabled) await grantStandingDelegation(getDb(), ref);
  else await revokeStandingDelegation(getDb(), ref);
  return { ok: true };
}
