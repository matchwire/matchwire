import {
  getConsentOverviewForPerson,
  getContactSharesForPerson,
  getDb,
  listCandidateRefusalHistoryForPerson,
  listMaterialConsentHistoryForPerson,
  listMaterialDisclosureHistoryForPerson,
  listMaterialRequestHistoryForPerson,
  type MaterialConsentHistoryEntry,
  type MaterialDisclosureHistoryEntry,
  type MaterialGrantTrigger,
  type MaterialRequestHistoryEntry,
} from "@matchwire/db";
import type {
  ConsentEventKind,
  ContactGrantTrigger,
  ContactSubject,
  IdentityGrantTrigger,
  MaterialRequestKind,
  SharingEndTrigger,
  VisibilityLevel,
} from "@matchwire/schema";

/**
 * The privacy ledger: five streams the person's own
 * choke reads supply (consent, materials, sharing requests, contacts and exclusions), merged
 * SERVER-SIDE into one newest-first timeline, counted, and paged. The rail
 * asks for the latest three plus the total; the full page asks for one page
 * of fifty. Every row is a fact that HAPPENED — a share that opened, a
 * request that was made or answered, a company designated — so a change of
 * sharing policy never lands here (D-034 for the name and contacts; the same rule
 * applied to a material's policy), the clock's closure of a pair is ONE
 * sentence, the consent side's, and so is a material share with the open it
 * wrote at the same instant, the share's (D-046). The merge stays in this module on
 * purpose: a person's ledger is bounded by their own activity, and the day
 * it is not, this file alone becomes a DB read (the callers see the same
 * page shape).
 */

export interface ConsentHistoryView {
  id: string;
  organizationName: string;
  kind: ConsentEventKind;
  level: VisibilityLevel | null;
  /** Why a seam-written grant fired; null on hand-written rows. */
  grantTrigger: IdentityGrantTrigger | null;
  /** Why a clock-written withdrawal fired; null on the person's own acts. */
  endTrigger: SharingEndTrigger | null;
  occurredAt: string;
}

/**
 * One material fact — the person's share acts (`company_*`) plus every
 * recorded access (`disclosure_events`). `policy_set` rows, clock-written
 * `company_withdrawn` rows and the `opened` row a share wrote at its own
 * instant never reach this shape ({@link materialLedgerRows}).
 */
export interface MaterialHistoryView {
  id: string;
  verb: "company_granted" | "company_withdrawn" | "opened" | "viewed" | "downloaded";
  /** The counterpart organization (the left join types it nullable; a company row always has one). */
  organizationName: string | null;
  /** The material's current label; null = deleted (the fallback copy renders). */
  materialLabel: string | null;
  /** Why a `company_granted` row was written; null on the person's own shelf grant. */
  grantTrigger: MaterialGrantTrigger | null;
  occurredAt: string;
}

/**
 * One request-layer fact — one sentence per fact. A request row contributes
 * its "asked" sentence, plus a decline or within-settings auto-answer at
 * resolution; a grant resolution contributes NOTHING here (the same
 * instant's `company_granted` row tells the answer).
 */
export interface RequestHistoryView {
  /** Unique per SENTENCE (`<rowId>:filed` / `<rowId>:resolved`) — the sort tiebreak stays total. */
  id: string;
  verb:
    | "requested_adhoc"
    | "requested_declared"
    | "requested_offer"
    | "requested_interview"
    | "requested_company_stage"
    | "declined"
    | "auto_answered";
  kind: MaterialRequestKind;
  /** The ask's free-text detail (kind `other` and friends) — shown with the kind label. */
  detail: string | null;
  organizationName: string;
  /** The ask's seat (ADR-0229): exactly one of the pair names it. */
  jobId: string | null;
  agreementId: string | null;
  /** The job's title; null on the agreed terms — the sentence says the topic word there (D-061). */
  jobTitle: string | null;
  occurredAt: string;
}

/** One contact grant — always seam-written, so the sentence always names its reach. */
export interface ContactHistoryView {
  id: string;
  organizationName: string;
  subject: ContactSubject;
  grantTrigger: ContactGrantTrigger;
  occurredAt: string;
}

/** One company exclusion, in the person's own words at that instant. */
export interface RefusalHistoryView {
  id: string;
  companyName: string;
  occurredAt: string;
}

export type PrivacyLedgerEntry =
  | { type: "consent"; entry: ConsentHistoryView }
  | { type: "material"; entry: MaterialHistoryView }
  | { type: "request"; entry: RequestHistoryView }
  | { type: "contact"; entry: ContactHistoryView }
  | { type: "refusal"; entry: RefusalHistoryView };

export interface PrivacyLedgerStreams {
  consent: ConsentHistoryView[];
  material: MaterialHistoryView[];
  request: RequestHistoryView[];
  contact: ContactHistoryView[];
  refusal: RefusalHistoryView[];
}

export interface PrivacyLedgerPage {
  /** This page's rows, newest first. */
  entries: PrivacyLedgerEntry[];
  /** Every row of every stream after the exclusions — the link's total count. */
  total: number;
  /** The page actually served (the request is clamped into `1..pageCount`). */
  page: number;
  /** At least 1, so an empty ledger is page 1 of 1. */
  pageCount: number;
}

export interface PrivacyLedgerPageRequest {
  /** 1-based; non-finite or out-of-range values clamp (an old bookmark is never a 400). */
  page: number;
  pageSize: number;
}

/** Codepoint order, never `localeCompare`: ISO stamps and machine ids must page the same on every host. */
const descending = (a: string, b: string): number => (a < b ? 1 : a > b ? -1 : 0);

/** One share's identity across the two tables: the material, the company, the instant. */
const shareInstant = (materialId: string, organizationId: string, occurredAt: Date): string =>
  `${materialId} ${organizationId} ${occurredAt.toISOString()}`;

/**
 * The material stream's rows: grants, withdrawals and recorded
 * accesses MINUS three kinds of row that tell no fact of their own —
 * `policy_set` (a change of sharing policy, the rule D-034 states for the name and
 * contacts); the clock's `company_withdrawn` (`end_trigger` set), whose
 * closure the consent side already tells in one sentence; and an `opened`
 * row with a `company_granted` row of the same material, company and
 * instant. Every share writer puts both rows in one transaction with one
 * `occurredAt` (`appendShareEvent`, `recordAutoOpensCore`, the migration's derived rows), so
 * that pair is ONE share, and its sentence is
 * the grant's, which carries the reason (one sentence per fact). An `opened`
 * at another instant — a share made before the name opened, opening later at
 * a fire point — is a fact of its own and keeps its row. The person's own
 * explicit withdrawal keeps its row. The AI's receipts
 * (`list_material_disclosure_events`) stay the whole ledger; only this page
 * folds.
 */
export function materialLedgerRows(
  acts: readonly MaterialConsentHistoryEntry[],
  accesses: readonly MaterialDisclosureHistoryEntry[],
): MaterialHistoryView[] {
  const shares = new Set(
    acts.flatMap((act) =>
      act.kind === "company_granted" && act.granteeOrganizationId !== null
        ? [shareInstant(act.materialId, act.granteeOrganizationId, act.occurredAt)]
        : [],
    ),
  );
  const rows: MaterialHistoryView[] = [];
  for (const act of acts) {
    if (act.kind === "policy_set" || (act.kind === "company_withdrawn" && act.endTrigger !== null))
      continue;
    rows.push({
      id: act.id,
      verb: act.kind,
      organizationName: act.organizationName,
      materialLabel: act.materialLabel,
      grantTrigger: act.grantTrigger,
      occurredAt: act.occurredAt.toISOString(),
    });
  }
  for (const access of accesses) {
    if (
      access.action === "opened" &&
      shares.has(shareInstant(access.materialId, access.granteeOrganizationId, access.occurredAt))
    )
      continue;
    rows.push({
      id: access.id,
      verb: access.action,
      organizationName: access.organizationName,
      materialLabel: access.materialLabel,
      grantTrigger: null,
      occurredAt: access.occurredAt.toISOString(),
    });
  }
  return rows;
}

/** The request stream's sentences: one "asked" per row, one resolution only for a decline or an auto-answer. */
export function requestLedgerRows(
  rows: readonly MaterialRequestHistoryEntry[],
): RequestHistoryView[] {
  return rows.flatMap((row): RequestHistoryView[] => {
    const facets = {
      kind: row.kind,
      detail: row.detail,
      organizationName: row.organizationName,
      jobId: row.jobId,
      agreementId: row.agreementId,
      jobTitle: row.jobTitle,
    };
    const filed: RequestHistoryView = {
      id: `${row.id}:filed`,
      verb:
        row.origin === "declaration"
          ? "requested_declared"
          : row.origin === "offer"
            ? "requested_offer"
            : row.origin === "interview"
              ? "requested_interview"
              : row.origin === "company_stage"
                ? "requested_company_stage"
                : "requested_adhoc",
      ...facets,
      occurredAt: row.createdAt.toISOString(),
    };
    if (row.resolvedAt === null) return [filed];
    const resolvedAt = row.resolvedAt.toISOString();
    if (row.status === "declined") {
      return [
        filed,
        { id: `${row.id}:resolved`, verb: "declined", ...facets, occurredAt: resolvedAt },
      ];
    }
    if (row.resolution === "delegation") {
      return [
        filed,
        { id: `${row.id}:resolved`, verb: "auto_answered", ...facets, occurredAt: resolvedAt },
      ];
    }
    return [filed];
  });
}

/**
 * Merge, count, and page. The order is total — `occurredAt` descending, then
 * `id` descending — so consecutive pages never overlap or skip: page 1's
 * oldest row is at or after page 2's newest. Pure, so the paging contract is
 * testable without a database.
 */
export function pagePrivacyLedger(
  streams: PrivacyLedgerStreams,
  request: PrivacyLedgerPageRequest,
): PrivacyLedgerPage {
  const merged: PrivacyLedgerEntry[] = [
    ...streams.consent.map((entry) => ({ type: "consent" as const, entry })),
    ...streams.material.map((entry) => ({ type: "material" as const, entry })),
    ...streams.request.map((entry) => ({ type: "request" as const, entry })),
    ...streams.contact.map((entry) => ({ type: "contact" as const, entry })),
    ...streams.refusal.map((entry) => ({ type: "refusal" as const, entry })),
  ].sort(
    (a, b) =>
      descending(a.entry.occurredAt, b.entry.occurredAt) || descending(a.entry.id, b.entry.id),
  );
  const pageSize = Number.isFinite(request.pageSize)
    ? Math.max(1, Math.trunc(request.pageSize))
    : 1;
  const total = merged.length;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const page = Number.isFinite(request.page)
    ? Math.min(Math.max(Math.trunc(request.page), 1), pageCount)
    : 1;
  const start = (page - 1) * pageSize;
  return { entries: merged.slice(start, start + pageSize), total, page, pageCount };
}

/**
 * The person's ledger page from the choke reads. `null` = the person is gone
 * (stale session) — the callers redirect, the same answer the consent read
 * gives. No new all-organization enumeration rides here (ADR-0203): every
 * name comes joined from the person's own rows.
 */
export async function loadPrivacyLedger(
  personId: string,
  request: PrivacyLedgerPageRequest,
): Promise<PrivacyLedgerPage | null> {
  const db = getDb();
  const [overview, acts, accesses, requests, contacts, refusals] = await Promise.all([
    getConsentOverviewForPerson(db, personId),
    listMaterialConsentHistoryForPerson(db, personId),
    listMaterialDisclosureHistoryForPerson(db, personId),
    listMaterialRequestHistoryForPerson(db, personId),
    getContactSharesForPerson(db, personId),
    listCandidateRefusalHistoryForPerson(db, personId),
  ]);
  if (overview === null) return null;
  return pagePrivacyLedger(
    {
      consent: overview.history.map((entry) => ({
        id: entry.id,
        organizationName: entry.organizationName,
        kind: entry.kind,
        level: entry.level,
        grantTrigger: entry.grantTrigger ?? null,
        endTrigger: entry.endTrigger ?? null,
        occurredAt: entry.occurredAt.toISOString(),
      })),
      material: materialLedgerRows(acts ?? [], accesses ?? []),
      request: requestLedgerRows(requests ?? []),
      contact: (contacts ?? []).map((share) => ({
        id: share.id,
        organizationName: share.organizationName,
        subject: share.subject,
        grantTrigger: share.grantTrigger,
        occurredAt: share.occurredAt.toISOString(),
      })),
      refusal: refusals.map((row) => ({
        id: row.id,
        companyName: row.companyName,
        occurredAt: row.createdAt.toISOString(),
      })),
    },
    request,
  );
}
