import {
  type CandidateDecisionKind,
  EMPLOYER_DECISION_KINDS,
  type EmployerDecisionKind,
  STRICT_UUID_PATTERN,
} from "@matchwire/schema";
import { candidateDecisionDetailHref } from "../lib/candidate-home";
import { staffDecisionDetailHref } from "../lib/staff-home";
import { DECISION_KIND_ORDER } from "./candidate-journey-labels";

/**
 * The `?panel=` grammar: ONE reserved parameter carries the
 * list-over-panel selection on every hosting surface. The value forms a
 * surface accepts are its realm's grammar:
 *
 * - a bare UUID            → candidate panel (`personId`; staff surfaces only)
 * - `<kind>:<ref>`         → decision panel (kind ∈ the HOST surface realm's
 *                            decision-kind registry, ref a UUID)
 *
 * A value resolves by the host surface's realm, so a shared panel URL means
 * something only inside that realm (the existing auth premise).
 * Anything else parses to null — the panel stays
 * closed and every other search parameter is left untouched. Pure
 * string/URLSearchParams functions only: hosts own the navigation (open =
 * push with `preventScrollReset`, step/close = replace).
 */

export const PANEL_PARAM = "panel";

export type PanelKind = "candidate" | "decision";

type PanelDecisionKind = EmployerDecisionKind | CandidateDecisionKind;

export type PanelSelection =
  | { kind: "candidate"; personId: string }
  | { kind: "decision"; decisionKind: PanelDecisionKind; ref: string };

/** One surface's accepted `?panel=` value forms — its own realm's registry. */
export interface PanelGrammar {
  /** Accept the bare-UUID person form (the staff surfaces' candidate panels). */
  person: boolean;
  decisionKinds: readonly PanelDecisionKind[];
}

export const STAFF_PANEL_GRAMMAR: PanelGrammar = {
  person: true,
  decisionKinds: EMPLOYER_DECISION_KINDS,
};

/**
 * Candidate surfaces read `<kind>:<ref>` only — a bare UUID stays closed. The
 * kinds are the STANDING ones ({@link DECISION_KIND_ORDER}): a kind no face
 * lists opens no panel.
 */
export const CANDIDATE_PANEL_GRAMMAR: PanelGrammar = {
  person: false,
  decisionKinds: DECISION_KIND_ORDER,
};

/** Parse one `?panel=` value; malformed or out-of-grammar input is null (panel closed). */
export function parsePanelValue(
  value: string | null,
  grammar: PanelGrammar,
): PanelSelection | null {
  if (value === null || value === "") return null;
  if (STRICT_UUID_PATTERN.test(value)) {
    return grammar.person ? { kind: "candidate", personId: value } : null;
  }
  const colon = value.indexOf(":");
  if (colon === -1) return null;
  const decisionKind = value.slice(0, colon);
  const ref = value.slice(colon + 1);
  if (
    !(grammar.decisionKinds as readonly string[]).includes(decisionKind) ||
    !STRICT_UUID_PATTERN.test(ref)
  )
    return null;
  return { kind: "decision", decisionKind: decisionKind as PanelDecisionKind, ref };
}

/** The value form of a selection — the round-trip inverse of the parser. */
export function panelValueOf(selection: PanelSelection): string {
  return selection.kind === "candidate"
    ? selection.personId
    : `${selection.decisionKind}:${selection.ref}`;
}

/**
 * The door href (R1): the CURRENT search string in full — filter, selected,
 * tab, page, endedPage, … — plus `panel`. Hosts render it as a normal
 * `<Link preventScrollReset>` (push: one history step, so back closes).
 */
export function panelOpenHref(
  pathname: string,
  searchParams: URLSearchParams,
  value: string,
): string {
  return `${pathname}?${searchWithPanel(searchParams, value).toString()}`;
}

/** The search string with `panel` set (step) or removed (close); all else kept. */
export function searchWithPanel(
  searchParams: URLSearchParams,
  value: string | null,
): URLSearchParams {
  const params = new URLSearchParams(searchParams);
  if (value === null) {
    params.delete(PANEL_PARAM);
  } else {
    params.set(PANEL_PARAM, value);
  }
  return params;
}

/**
 * The selection's canonical standalone URL — the deep-link door AND the
 * panel's fetcher target (R3: the existing detail loaders are the single
 * origin; no panel-only read route exists). The candidate form takes the
 * surface-supplied `?job=` context (R3 — the surface decides; the shared
 * URL delegates it to the surface default).
 */
export function panelCanonicalHref(
  selection: PanelSelection,
  candidateJobId?: string,
  decisionRealm?: "candidate",
): string {
  if (selection.kind === "decision") {
    // The path names the realm (D-126): the candidate host reads `/decisions/…`,
    // the staff hosts `/org/decisions/…`.
    if (decisionRealm === "candidate") {
      // A match has no seat under Decisions (ADR-0235 §2): the job page is
      // the match's own page, so it is what the panel reads and what Expand
      // opens — never `/decisions/match/…`, whose loader only redirects there.
      if (selection.decisionKind === "match") return `/search/${selection.ref}`;
      return candidateDecisionDetailHref(selection.decisionKind, selection.ref);
    }
    return staffDecisionDetailHref(selection.decisionKind, selection.ref);
  }
  return `/candidates/${selection.personId}${
    candidateJobId !== undefined ? `?job=${encodeURIComponent(candidateJobId)}` : ""
  }`;
}

/**
 * The panel's fetcher target: the canonical URL plus the `_panel=1` read
 * marker. The decision detail loader answers a DECIDED ref under this
 * marker with its 404-shaped view instead of the standalone page's history
 * redirect — a fetcher redirect would navigate the hosting page out from
 * under the walk (and the route's own `shouldRevalidate` is no guard for it:
 * a fetcher-read route's module arrives lazily with the first read, and a
 * re-read the router carries over unasked never consults it). The vanished
 * target then renders R4's in-panel not-found while the walk carries on.
 */
export function panelFetchHref(
  selection: PanelSelection,
  candidateJobId?: string,
  decisionRealm?: "candidate",
): string {
  const canonical = panelCanonicalHref(selection, candidateJobId, decisionRealm);
  return `${canonical}${canonical.includes("?") ? "&" : "?"}_panel=1`;
}

/**
 * Whether `request` is a hosting panel's read — it carries the marker
 * {@link panelFetchHref} adds. The pages a panel reads guard only this read
 * in their `clientLoader` (D-295): a cut-off panel read answers `ReadFailed`
 * to the panel, while moving to the page itself, and the page's own
 * re-reads, still fail into the boundary.
 */
export function isPanelRead(request: Request): boolean {
  return new URL(request.url).searchParams.get("_panel") === "1";
}
