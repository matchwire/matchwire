import {
  displayRequisitionState,
  isClosedRequisitionState,
  type JobStaffPerson,
  type RequisitionState,
} from "@matchwire/schema";

/**
 * The jobs ledger's URL lens: pure folds from `?tab=` / `?owner=` /
 * `?page=` to the rendered state, the row→tab projection, and the owner facet.
 * Everything here is loader-side and deterministic — the route consumes these,
 * it never re-derives them.
 */

const JOBS_TAB_VALUES = ["open", "draft", "closed"] as const;
export type JobsTab = (typeof JOBS_TAB_VALUES)[number];

/** Rows per ledger page (a typical organization fits one page). */
export const JOBS_PAGE_SIZE = 20;

/** The owner lens: `"me"`, a facet personId, or `null` = no filter. */
export type JobsOwner = string | null;

/** Fold a raw `?tab=` value — anything unknown is `open` (old URLs keep working; `open` is canonically the parameter's absence). */
export function jobsTabOf(raw: string | null): JobsTab {
  const found = JOBS_TAB_VALUES.find((value) => value === raw);
  return found ?? "open";
}

/** The facts one ledger row's tab membership folds from. */
export interface JobsTabFacts {
  requisitionState: RequisitionState;
  published: boolean;
  hasConvertedHire: boolean;
}

/**
 * A row's tab: fold {@link displayRequisitionState} FIRST (the derived-filled
 * closure counts as ended), then closed-history → `closed`, published →
 * `open`, remainder → `draft`. The same derivation order as the board's
 * classification, so an `on_hold` published row stays published and an
 * unpublished converted row lands in the ended group.
 */
export function jobsTabOfRow(facts: JobsTabFacts): JobsTab {
  if (isClosedRequisitionState(displayRequisitionState(facts))) return "closed";
  return facts.published ? "open" : "draft";
}

/** The job head's single state chip: the ledger's four display words. */
const JOB_HEAD_CHIP_VALUES = ["open", "draft", "postingEnded", "filled"] as const;
export type JobHeadChip = (typeof JOB_HEAD_CHIP_VALUES)[number];

/**
 * The head chip folds THROUGH {@link jobsTabOfRow} (the ledger's own
 * projection) so the chip and the list tab can never classify one job
 * differently: `open`/`draft` pass straight through, and the `closed` tab
 * splits into filled (derived) versus ended or draft by publication.
 */
export function jobHeadChipOf(facts: JobsTabFacts): JobHeadChip {
  const tab = jobsTabOfRow(facts);
  if (tab !== "closed") return tab;
  if (displayRequisitionState(facts) === "filled") return "filled";
  return facts.published ? "postingEnded" : "draft";
}

/** One owner-facet entry; the viewer's own entry carries `value: "me"` so their personId never leaves the loader. */
export interface JobsOwnerFacetEntry {
  value: string;
  name: string;
}

/**
 * The owner facet: the union of ALL rows' owners (never only the visible
 * page), deduped by personId, name-ascending (personId tiebreak). The
 * viewer's entry is aliased to `me`.
 */
export function jobsOwnerFacetOf(
  rows: readonly { owners: JobStaffPerson[] | null }[],
  viewerPersonId: string,
): JobsOwnerFacetEntry[] {
  const byPersonId = new Map<string, JobStaffPerson>();
  for (const row of rows) {
    for (const owner of row.owners ?? []) {
      if (!byPersonId.has(owner.personId)) byPersonId.set(owner.personId, owner);
    }
  }
  return [...byPersonId.values()]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.personId < b.personId ? -1 : 1))
    .map((owner) => ({
      value: owner.personId === viewerPersonId ? "me" : owner.personId,
      name: owner.name,
    }));
}

/**
 * Fold the URL's owner lens: `?owner=` wins; the retired `?filter=mine` reads as `owner=me` so
 * old URLs keep working. `me` is always
 * accepted (the viewer is always resolvable); any other value must sit in the
 * facet or it folds to no filter.
 */
export function jobsOwnerOf(
  searchParams: Pick<URLSearchParams, "get">,
  facet: readonly JobsOwnerFacetEntry[],
): JobsOwner {
  const raw = searchParams.get("owner") ?? (searchParams.get("filter") === "mine" ? "me" : null);
  if (raw === null) return null;
  if (raw === "me") return "me";
  return facet.some((entry) => entry.value === raw) ? raw : null;
}

/** Does a row match the owner lens? `me` reads the SQL-derived flag, a personId reads the owners list. */
export function rowMatchesOwner(
  row: { viewerIsOwner: boolean; owners: JobStaffPerson[] | null },
  owner: JobsOwner,
): boolean {
  if (owner === null) return true;
  if (owner === "me") return row.viewerIsOwner;
  return (row.owners ?? []).some((candidate) => candidate.personId === owner);
}

/**
 * The canonical ledger URL for a lens state: absences stay absent (`tab=open`,
 * no owner, page 1 all drop their parameter), so tab/owner moves reset the
 * page by construction — the caller simply omits `page`.
 */
export function jobsListHref(state: { tab: JobsTab; owner: JobsOwner; page?: number }): string {
  const params = new URLSearchParams();
  if (state.tab !== "open") params.set("tab", state.tab);
  if (state.owner !== null) params.set("owner", state.owner);
  if (state.page !== undefined && state.page > 1) params.set("page", String(state.page));
  const query = params.toString();
  return query === "" ? "/jobs" : `/jobs?${query}`;
}
