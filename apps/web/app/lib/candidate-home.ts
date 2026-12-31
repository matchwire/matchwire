/**
 * The candidate home's URL (ADR-0240): the bare root. `/` answers a candidate
 * session with the candidate home even when a staff session coexists
 * (`routes/home.tsx`), so every candidate-side way "home" — shell nav, lockup,
 * the shell's error face, breadcrumbs, the onboarding landing, the
 * staff→candidate switch and the candidate settings deep link — reads this one
 * constant. Only the context-menu switch changes realm.
 */
export const CANDIDATE_HOME_HREF = "/";

/**
 * The staff shell's "switch to the candidate side" door. The switch is the one
 * link that must say which realm it wants: a staff-only visitor on the bare
 * `/` is forwarded back to `/org`, so the door keeps the explicit realm and the
 * home loader answers it — a permanent redirect to the bare `/` with a
 * candidate session, the candidate sign-in without one.
 */
export const CANDIDATE_SWITCH_HREF = "/?realm=candidate";

/** Relative-URL scratch origin — never rendered; `URL` only combines the query. */
export const SCRATCH_ORIGIN = "https://matchwire.invalid";

/**
 * The candidate's Decisions list. `/decisions` and
 * `/decisions/:kind/:ref` are the candidate's by path (ADR-0240, D-126), so the
 * URLs are bare; the old `?realm=` pin is answered with a 301
 * that drops it. Every candidate-face LINK, redirect and navigation into
 * Decisions goes through these helpers, and fetcher POSTs go to the same path.
 */
export const CANDIDATE_DECISIONS_HREF = "/decisions";

export interface CandidateDecisionsTarget {
  /** A standing kind's tab, or `log`. */
  tab?: string;
  page?: number;
  logPage?: number;
  /** A `?panel=` value (`<kind>:<ref>`). */
  panel?: string;
}

/** The list with its tab / page / panel — combined through `URL`, never by string surgery. */
export function candidateDecisionsHref(target: CandidateDecisionsTarget = {}): string {
  const url = new URL(CANDIDATE_DECISIONS_HREF, SCRATCH_ORIGIN);
  if (target.tab !== undefined) url.searchParams.set("tab", target.tab);
  if (target.page !== undefined) url.searchParams.set("page", String(target.page));
  if (target.logPage !== undefined) url.searchParams.set("logPage", String(target.logPage));
  if (target.panel !== undefined) url.searchParams.set("panel", target.panel);
  return `${url.pathname}${url.search}`;
}

/** One decision's standalone seat. The ref is URL-encoded: a fact's ref may carry a colon or non-ASCII. */
export function candidateDecisionDetailHref(kind: string, ref: string): string {
  return `${CANDIDATE_DECISIONS_HREF}/${kind}/${encodeURIComponent(ref)}`;
}
