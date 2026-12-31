import {
  type AddCandidateRefusalInput,
  addCandidateRefusal,
  type CandidateRefusalListRow,
  type CandidateRefusalRefusalReason,
  CandidateRefusalRefusedError,
  type CandidateRefusalSuggestionRow,
  confirmCandidateRefusalSuggestion,
  dismissCandidateRefusalSuggestion,
  getCandidateProfile,
  getDb,
  listCandidateRefusals,
  listCandidateRefusalSuggestions,
  revokeCandidateRefusal,
} from "@matchwire/db";
import { companyNameKey, type WorkEntry } from "@matchwire/schema";

/**
 * Require a candidate session. An agent can read and add exclusions through the same
 * database functions. Revoking one can expose the person to more companies, so only the
 * person can revoke it by row ID in the UI. Keep suggestions and both answers in that UI
 * too. Confirming a suggested company binds the name as firmly as selecting it directly
 * (ADR-0137).
 */

export type ChangeCandidateRefusalResult =
  | { ok: true }
  | { refused: CandidateRefusalRefusalReason };

/**
 * Refuse one company's matches for the SESSION person through the choke
 * point — org arm or name arm ({@link AddCandidateRefusalInput}). Idempotent;
 * a typed name binds only on a certain match and stays name-only otherwise.
 */
export async function addRefusalForPerson(
  input: AddCandidateRefusalInput,
): Promise<ChangeCandidateRefusalResult> {
  try {
    await addCandidateRefusal(getDb(), input);
    return { ok: true };
  } catch (error) {
    if (error instanceof CandidateRefusalRefusedError) {
      return { refused: error.reason };
    }
    throw error;
  }
}

/** Revoke one refusal ROW for the SESSION person (bound or name-only alike). Idempotent no-op when inactive. */
export async function revokeRefusalForPerson(input: {
  personId: string;
  refusalId: string;
}): Promise<ChangeCandidateRefusalResult> {
  try {
    await revokeCandidateRefusal(getDb(), input);
    return { ok: true };
  } catch (error) {
    if (error instanceof CandidateRefusalRefusedError) {
      return { refused: error.reason };
    }
    throw error;
  }
}

/** The SESSION person's ACTIVE refusals, oldest first, with the bound org's live official name joined. */
export async function listRefusalsForPerson(personId: string): Promise<CandidateRefusalListRow[]> {
  return await listCandidateRefusals(getDb(), personId);
}

/**
 * The SESSION person's suggestions: per active name-only row, the
 * near registrations they have not answered yet — derived on every load,
 * never stored, rows without one omitted.
 */
export async function listSuggestionsForPerson(
  personId: string,
): Promise<CandidateRefusalSuggestionRow[]> {
  return await listCandidateRefusalSuggestions(getDb(), personId);
}

/** Confirm for the SESSION person: bind the name-only row to the suggested org through the choke. */
export async function confirmSuggestionForPerson(input: {
  personId: string;
  refusalId: string;
  organizationId: string;
}): Promise<ChangeCandidateRefusalResult> {
  try {
    await confirmCandidateRefusalSuggestion(getDb(), input);
    return { ok: true };
  } catch (error) {
    if (error instanceof CandidateRefusalRefusedError) {
      return { refused: error.reason };
    }
    throw error;
  }
}

/** Reject for the SESSION person: record the pair so the org is never suggested to them again. Idempotent. */
export async function dismissSuggestionForPerson(input: {
  personId: string;
  organizationId: string;
}): Promise<ChangeCandidateRefusalResult> {
  try {
    await dismissCandidateRefusalSuggestion(getDb(), input);
    return { ok: true };
  } catch (error) {
    if (error instanceof CandidateRefusalRefusedError) {
      return { refused: error.reason };
    }
    throw error;
  }
}

/**
 * The ③ list's DERIVED rows (ADR-0205 revised): the person's
 * current-employer names, read from the work history at render time exactly
 * as the eligibility seam derives them at evaluation time — `current: true`
 * entries only, nothing stored, so ending the tenure makes the row vanish on
 * the next load with nothing to revoke (which is why these rows carry no
 * delete control). Display is the person's own words verbatim, deduplicated
 * by `companyNameKey` (first spelling wins) and ordered ascending by that
 * key — a stable order independent of entry order. Whether a name certainly
 * matches a registration does not enter here: the derivation gate's efficacy
 * is the seam's business, the list's honesty is the words (the same stance
 * as a name-only manual row).
 */
export function deriveCurrentEmployerNames(work: readonly WorkEntry[] | undefined): string[] {
  const byKey = new Map<string, string>();
  for (const entry of work ?? []) {
    if (entry.current !== true) continue;
    const key = companyNameKey(entry.name);
    if (!byKey.has(key)) byKey.set(key, entry.name);
  }
  return [...byKey.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, name]) => name);
}

/** The SESSION person's derived ③ names ({@link deriveCurrentEmployerNames} over their own stored profile). */
export async function listDerivedRefusalNamesForPerson(personId: string): Promise<string[]> {
  const record = await getCandidateProfile(getDb(), personId);
  return deriveCurrentEmployerNames(record?.resume.work);
}
