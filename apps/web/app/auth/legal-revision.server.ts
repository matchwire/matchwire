import { getDb, listLegalAcceptancesForPerson } from "@matchwire/db";
import { latestAcceptedVersions, staleLegalDocuments } from "@matchwire/schema";
import {
  configuredLegalRevisionNotice,
  type LegalDocument,
  type LegalRevisionMode,
  type LegalRevisionNotice,
  legalRevisionMode,
} from "../legal-documents.server";

/**
 * The revision-notice gate predicate: the pure composition
 * `staleLegalDocuments(configuredLegalDocuments(), fold(person's ledger))`
 * behind both realm session gates. Null = pass. With ZERO documents
 * configured (the self-host default) it returns null before ANY database
 * read — the notice adds no work there. Everything here is derived
 * per-request from env + the append-only ledger; no mutable "seen" state
 * exists anywhere (ADR-0202's fold-only posture).
 */
export interface PendingLegalRevision {
  /** The whole derived env configuration (documents, flags, display text). */
  notice: LegalRevisionNotice;
  /** The configured documents this person has not accepted at the configured identifier. */
  stale: LegalDocument[];
  /** Which ceremony the interstitial holds (R4). */
  mode: LegalRevisionMode;
  /** True while the person has NO ledger row at all — the first-consent copy arm. */
  firstConsent: boolean;
}

/**
 * What (if anything) this person must confirm or consent to before the
 * gates open. One ledger read per call while configured (person resolution
 * included); zero reads unconfigured. An unknown person (mid-request
 * erasure) folds an empty stream — every configured document reads stale,
 * which shows the notice on failure.
 */
export async function pendingLegalRevision(personId: string): Promise<PendingLegalRevision | null> {
  const notice = configuredLegalRevisionNotice();
  if (notice.documents.length === 0) return null;
  const events = (await listLegalAcceptancesForPerson(getDb(), personId)) ?? [];
  const stale = staleLegalDocuments(notice.documents, events);
  if (stale.length === 0) return null;
  const acceptedKinds = new Set(latestAcceptedVersions(events).keys());
  return {
    notice,
    stale,
    mode: legalRevisionMode(stale, acceptedKinds, notice.reconsentKinds),
    firstConsent: events.length === 0,
  };
}
