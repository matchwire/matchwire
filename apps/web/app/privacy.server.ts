import {
  CANDIDATE_VIEWER,
  getContactSharesForPerson,
  getDb,
  getDisclosurePoliciesForPerson,
  getPhoneState,
  jobSeatListEntry,
  listCandidaciesForPerson,
  listPairSharingClocksForPerson,
} from "@matchwire/db";
import {
  ACTIVE_CANDIDACY_STATES,
  type CandidacyState,
  type DisclosurePolicy,
} from "@matchwire/schema";
import { getCandidateTimeZone } from "./availability.server";
import type { AutoSharedMaterialView } from "./components/settings/privacy-rail";
import type { SharedCompanyRowView } from "./components/settings/shared-companies-section";
import type { MaterialPrivacyRowView } from "./components/settings/materials-privacy-section";
import { loadConsentSettings } from "./consent.server";
import { loadMaterialPrivacy } from "./material-privacy.server";

const DAY_MS = 86_400_000;

/**
 * The privacy surface's shared PRESENT-tense read model — what BOTH /privacy
 * and /privacy/history render beside the record: the live-share companies
 * (②'s rows and the history rail's slim card) and the sharing schedule the
 * automatic sharing rail shows. The record itself (the past) is the
 * one ledger read, `privacy-ledger.server`. Composed from the
 * existing choke reads only — no new all-organization enumeration
 * (ADR-0203's list-reads posture).
 */

const ACTIVE_STATES: ReadonlySet<CandidacyState> = new Set(ACTIVE_CANDIDACY_STATES);

export interface PrivacyOverview {
  /** ②'s rows: full-consent ∪ live material shares ∪ contact grants, name-sorted (id tiebreak). */
  sharedCompanies: SharedCompanyRowView[];
  /** ①'s standing identity row: the folded name policy (default on_match). */
  identityPolicy: DisclosurePolicy;
  /** ①'s contact rows: the folded email/phone policies (default on_scheduling — D-007). */
  emailPolicy: DisclosurePolicy;
  phonePolicy: DisclosurePolicy;
  /** D-014: the phone number row exists only for a contact-use verified number. */
  phoneRowVisible: boolean;
  /** ①'s material rows: current policy, the open set ② composes, and the preview's file facets. */
  materialsSummary: MaterialPrivacyRowView[];
  /** The rail derivation rows: every existing material with its saved policy. */
  autoSharedMaterials: AutoSharedMaterialView[];
  timeZone: string | null;
}

/** `null` = the person is gone (stale session) — the callers redirect. */
export async function loadPrivacyOverview(personId: string): Promise<PrivacyOverview | null> {
  const settings = await loadConsentSettings(personId);
  if (settings === null) return null;
  const [materialPrivacy, candidacies, timeZone, disclosurePolicies, contactShares, phoneState] =
    await Promise.all([
      loadMaterialPrivacy(personId),
      listCandidaciesForPerson(getDb(), CANDIDATE_VIEWER, personId),
      getCandidateTimeZone(personId),
      getDisclosurePoliciesForPerson(getDb(), personId),
      getContactSharesForPerson(getDb(), personId),
      getPhoneState(getDb(), personId),
    ]);

  // ②'s row population: the name side (activeLevel=full — an anonymous-only
  // grant shares no person-identifying fact, so it makes no row) unioned
  // with the material side (every org some material's gate opens to now).
  const rowsById = new Map<string, SharedCompanyRowView>();
  const rowFor = (organizationId: string, organizationName: string): SharedCompanyRowView => {
    let row = rowsById.get(organizationId);
    if (row === undefined) {
      row = {
        organizationId,
        organizationName,
        nameShared: false,
        contacts: [],
        materials: [],
        candidacies: [],
        shareEnds: null,
      };
      rowsById.set(organizationId, row);
    }
    return row;
  };
  for (const grantee of settings.overview.grantees) {
    if (grantee.activeLevel !== "full") continue;
    rowFor(grantee.organizationId, grantee.organizationName).nameShared = true;
  }
  // Contact grants make a row too: a company holding only a contact channel
  // still appears (the withdrawal verb stays on the name — a delivered
  // contact does not come back, D-010).
  for (const share of contactShares ?? []) {
    rowFor(share.organizationId, share.organizationName).contacts.push(share.subject);
  }
  for (const entry of materialPrivacy.summary) {
    for (const open of entry.openOrganizations) {
      rowFor(open.organizationId, open.organizationName).materials.push({
        materialId: entry.materialId,
        label: entry.label,
      });
    }
  }
  // Active candidacies attach to EXISTING rows only: the table lists live
  // shares — a candidacy whose share was withdrawn adds no row here.
  for (const entry of candidacies) {
    // The row lists the job seats; an agreed-terms seat (ADR-0229) names none.
    const candidacy = jobSeatListEntry(entry);
    if (candidacy === null || !ACTIVE_STATES.has(candidacy.state)) continue;
    const row = rowsById.get(candidacy.organizationId);
    if (row === undefined) continue;
    row.candidacies.push({ candidacyId: candidacy.candidacyId, jobTitle: candidacy.jobTitle });
  }
  // The grace line: a pair whose engagements ALL ended shows
  // the remaining days of sharing with the door to the selection that ended
  // last: a job's ended screen, or for agreed terms the chat they were agreed
  // in (an agreed-terms seat has no page of its own). Serve-time derivation —
  // the clock's writes stay the sweep's; days are ceiling-rounded so the
  // last partial day still reads one day left.
  const clocks = await listPairSharingClocksForPerson(getDb(), personId, [...rowsById.keys()]);
  const now = Date.now();
  for (const [organizationId, clock] of clocks) {
    const row = rowsById.get(organizationId);
    if (row === undefined || !clock.allEnded) continue;
    if (clock.shareEndsAt === null || clock.lastEnded === null) continue;
    if (clock.shareEndsAt.getTime() <= now) continue;
    row.shareEnds = {
      daysLeft: Math.max(1, Math.ceil((clock.shareEndsAt.getTime() - now) / DAY_MS)),
      href:
        clock.lastEnded.kind === "job"
          ? `/engagements/${clock.lastEnded.jobId}`
          : clock.lastEnded.threadId === null
            ? null
            : `/conversations/${clock.lastEnded.threadId}`,
    };
  }
  const sharedCompanies = [...rowsById.values()].sort(
    (a, b) =>
      a.organizationName.localeCompare(b.organizationName) ||
      a.organizationId.localeCompare(b.organizationId),
  );

  return {
    sharedCompanies,
    // The fold defaults apply with no stream row (identity on_match, the
    // contacts on_scheduling — D-007); `null` only on a vanished person,
    // which the settings read above already refused.
    identityPolicy: disclosurePolicies?.identity ?? "on_match",
    emailPolicy: disclosurePolicies?.email ?? "on_scheduling",
    phonePolicy: disclosurePolicies?.phone ?? "on_scheduling",
    phoneRowVisible: phoneState.phone !== null && phoneState.contactUse,
    materialsSummary: materialPrivacy.summary,
    autoSharedMaterials: materialPrivacy.summary.map((entry) => ({
      materialId: entry.materialId,
      label: entry.label,
      policy: entry.policy,
    })),
    timeZone,
  };
}
