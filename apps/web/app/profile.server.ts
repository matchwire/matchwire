import {
  candidateProfileAfterCommitSlot,
  getExtensionBundle,
  hasExtension,
} from "@matchwire/edition";
import {
  type CandidateAccountDeletionOutcome,
  type Database,
  deleteCandidateAccount,
  type ErasureRefusalReason,
  ErasureRefusedError,
  findOrCreatePersonByEmail,
  getCandidateProfile,
  getDb,
  getOwnContactChannels,
  OccupationUnknownError,
  ProfileSectionsInvalidError,
  ProfileVersionConflictError,
  type SaveCandidateProfileSectionsInput,
  saveCandidateProfileSections,
} from "@matchwire/db";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  type SupportedLocale,
} from "@matchwire/schema";
import { createNonDbErasureEdges } from "./erasure-edges.server";
import { displayPhone } from "./lib/display-phone";
import { allowedPhoneCountries } from "./phone.server";

/**
 * Server-side profile/session data access (ADR-0077): React Router
 * loaders/actions are the web app's trusted server tier and call the
 * `@matchwire/db` choke points directly — the same seams the MCP tools
 * reuse. Every read and write here is keyed on the PERSON: a candidate
 * belongs to no organization (ADR-0070), so nothing on this tier narrows by
 * one. The reindex + talent-pool-rules enqueues ride the choke points' own
 * transaction (ADR-0082), so nothing here enqueues — the save and its jobs
 * commit or roll back together.
 */

/**
 * Find-or-create the person for a sign-up (global email identity — one
 * person row per human, service-wide) — the auth realm's `persons` anchor,
 * called from the better-auth user-create hook. Person-scoped at any
 * organization count: creation goes through `createCandidateProfile`
 * (version-1 profile with minimal basics), whose transaction carries the
 * reindex + rules enqueues.
 * The input email is lowercased before the find AND the create —
 * `persons.email` is always lowercase, and this tier does not depend on
 * better-auth's own normalization.
 *
 * Self-signup is the ONE creation path that seeds `mobility` (the choke
 * derives `openToWork` from it): organization-side creation shares the same
 * choke but stays unset — a default there would surface every staff member
 * as open to work. The default is not the person's own statement, so no
 * `availability_signals` echo fires; the first explicit change echoes via
 * `saveIntent` as before. The found branch never writes.
 */
export async function findOrCreatePerson(
  db: Database,
  input: { email: string; locale?: SupportedLocale },
): Promise<{ personId: string }> {
  const email = input.email.toLowerCase();
  const person = await findOrCreatePersonByEmail(db, email, {
    // Seed the recipient locale from the sign-up request: notification mail
    // reads this column at send time, where no request exists (ADR-0164).
    ...(input.locale === undefined ? {} : { locale: input.locale }),
    resume: {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      // Nameless on purpose: the display name is profile manual
      // input; sign-up never fakes one from the email address.
      basics: {},
      mobility: "open_to_move",
    },
  });
  return { personId: person.personId };
}

/** Load the session person's profile record (null = person gone). */
export async function loadProfile(personId: string) {
  return await getCandidateProfile(getDb(), personId);
}

/** The person's own contact channels as /profile mirrors them — `null` per channel the sharing world does not hold. */
export interface OwnContacts {
  email: string | null;
  /** Display form (`+81 9012345678`), never the stored E.164. */
  phone: string | null;
}

/**
 * Read the session person's verified contact channels for the read-only
 * projection on /profile (D-048): the same eligibility gate the sharing
 * world reads, so what the person sees is what a grantee could read — an
 * auth-only number is absent, not hidden. The allowed-country list is a
 * server-only env read (ADR-0077), so the display form is settled here.
 */
export async function loadOwnContacts(personId: string): Promise<OwnContacts> {
  const channels = await getOwnContactChannels(getDb(), personId);
  return {
    email: channels.email,
    phone: channels.phone === null ? null : displayPhone(channels.phone, allowedPhoneCountries()),
  };
}

export type CandidateAccountDeletionResult =
  | { ok: true; outcome: CandidateAccountDeletionOutcome }
  | { refused: ErasureRefusalReason };

/**
 * Delete the SESSION person's candidate account through the candidate
 * door `deleteCandidateAccount` (ADR-0219): with an organization seat the
 * candidate side closes and the person stays (`closed`); without one the
 * account is the person and the whole person erases through `erasePerson`
 * (`erased`). Person-keyed, `FOR UPDATE`, synchronous, atomic. Typed
 * refusals surface as form errors; zero writes on refusal. The injected
 * non-DB edge extends the same transaction to the stored import objects
 * (S3), fail-closed. No reindex pairing: the
 * sweep already deletes the chunks, and a stale queued reindex converges to
 * zero when its owner is missing.
 */
export async function deleteCandidateAccountForPerson(
  personId: string,
): Promise<CandidateAccountDeletionResult> {
  try {
    const { outcome } = await deleteCandidateAccount(getDb(), personId, createNonDbErasureEdges());
    return { ok: true, outcome };
  } catch (error) {
    if (error instanceof ErasureRefusedError) {
      return { refused: error.reason };
    }
    throw error;
  }
}

export type SaveProfileSectionsResult =
  | { ok: true; version: number; previous: CandidateProfile; resume: CandidateProfile }
  | { conflict: string }
  // `code` mirrors ProfileSectionsInvalidError.issues — the machine-readable
  // half `translateProfileIssues` classifies length ceilings by (ADR-0153).
  | { invalid: string; issues: readonly { path: string; message: string; code: string }[] }
  | { notFound: true };

/**
 * Section-merge save through the ONE `saveCandidateProfileSections` choke
 * point: read→version-check→merge→re-parse→save in one transaction,
 * shared verbatim with the MCP `save_conditions` tool. Both of the choke's
 * forms pass through: the sections a caller built from its own read, or an
 * `edit` of the document the choke reads under its lock. Typed results for
 * the user-facing rejections; `previous`/`resume` are the pre-merge and saved
 * documents for the caller's verbatim-chip diff.
 */
export async function saveProfileSections(
  input: SaveCandidateProfileSectionsInput & { operation?: object | undefined; source?: "import" },
): Promise<SaveProfileSectionsResult> {
  try {
    const { operation, source = "ui", ...change } = input;
    const origin = operation && ({ source, operation } as const);
    const { version, previous, resume } = await saveCandidateProfileSections(
      getDb(),
      change,
      origin,
    );
    return { ok: true, version, previous, resume };
  } catch (error) {
    if (error instanceof ProfileVersionConflictError) {
      return { conflict: error.message };
    }
    if (error instanceof ProfileSectionsInvalidError) {
      // `issues` carries the choke's per-field Zod issues (path pre-joined)
      // for callers that render field-level errors; `invalid` stays
      // the joined human-facing text existing callers show as-is.
      return { invalid: error.message, issues: error.issues };
    }
    if (error instanceof OccupationUnknownError) {
      // An occupation number that names no row (ADR-0237): the combobox
      // only ever sends numbers it was handed, so this is a hand-built
      // submission — the generic invalid-submission answer, no field issue.
      return { invalid: error.message, issues: [] };
    }
    if (error instanceof RangeError) {
      // The choke's missing/cross-organization person signal has the same RangeError
      // shape as saveCandidateProfile. The session person is gone, so callers
      // sign the session out.
      return { notFound: true };
    }
    throw error;
  }
}

/** One opaque key per authenticated web action, even when it writes multiple entries. */
export function beginProfileOperation(request: Request, personId: string) {
  if (!hasExtension(candidateProfileAfterCommitSlot)) return;
  const operation = Object.freeze({});
  const failed = () => console.error("Candidate profile preparation failed");
  async function prepare() {
    for (const hook of getExtensionBundle(candidateProfileAfterCommitSlot)) {
      try {
        void hook.prepare?.({ request, personId, operation }).catch(failed);
      } catch {
        failed();
      }
    }
  }
  void prepare().catch(failed);
  return operation;
}
