import type { TFunction } from "i18next";
import { UNDO_TOAST_MS } from "../components/ui/toast";
import { isTransportFailed, type TransportFailed } from "./transport-failure";
import type { useInPageSave } from "./use-in-page-save";

/**
 * The job page's weak and strong interest verbs (`/search/:jobId`, D-088(3),
 * D-105): the star's `saved` / `dismissed`, the strong `interested` with its
 * note, and `withdrawn` for the no-JS leg.
 */
export const INTEREST_KINDS = ["interested", "saved", "dismissed", "withdrawn"] as const;

/** The job page action's response shapes — the page's one fetcher rail is typed on them. */
export type SearchJobSaveData =
  | { error: string }
  | {
      ok: true;
      verb: (typeof INTEREST_KINDS)[number] | "passed" | "reopened";
      /**
       * On `interested`: whether this verb completed the pair. A mutual pair
       * is a fixed fact (D-059) — the toast then carries no undo.
       */
      mutual?: boolean;
      /** On `interested`: whether it was shown again after a withdrawal. It has no undo either. */
      renewed?: boolean;
      /**
       * On `passed`: the pass answered the company's open proposal — an
       * answer to a proposal has no undo (D-059), so the toast carries none.
       */
      final?: boolean;
    }
  | { ok: true; draft: string | null };

/** What `useInPageSave`'s `toastFor` returns: one completion toast, or none. */
export type SearchJobToast = ReturnType<Parameters<typeof useInPageSave>[0]>;

/**
 * The job page's completion toast for one answer of its rail (ADR-0138):
 * pure, so the one arm that must stay silent can be pinned without the page.
 * Keys carry their namespace (`search:`) because this module has no
 * `useTranslation` context for the extractor to read.
 *
 * - An answer cut off before the server's verdict (`TransportFailed`) says
 *   nothing here — the page's `SendFailedBanner` speaks (D-248). Without
 *   this arm the fall-through below would read it as the interested undo's
 *   completion and announce a successful undo for a write that never
 *   arrived.
 * - Errors stay on the page's `interest-error` Banner; the note draft's
 *   answer and the star's own verbs ride their own seats.
 * - `interested` and `passed` carry an undo while the ledger allows one
 *   (`undo` re-enters the same rail); a mutual pair and a final pass are
 *   fixed facts (D-059) and carry none.
 * - `withdrawn` — the interested undo's completion — is a plain notice on
 *   the face's dedupe key.
 */
export function searchJobToast(
  saved: SearchJobSaveData | TransportFailed,
  {
    t,
    companyName,
    undo,
  }: {
    t: TFunction;
    companyName: string;
    undo: (action: "undo-interest" | "undo-pass") => void;
  },
): SearchJobToast {
  if (isTransportFailed(saved)) return null;
  if ("error" in saved || "draft" in saved) return null;
  // The star's saved / dismissed ride the star's own fetcher and toasts.
  if (saved.verb === "saved" || saved.verb === "dismissed") return null;
  if (saved.verb === "interested") {
    if (saved.renewed === true) {
      return { title: t("search:job.renewedInterestToast"), dedupeKey: "search-job-saved" };
    }
    // An interested that completed the pair is terminal (ADR-0138's table:
    // mutual interest is a fixed fact, D-059): the card's own
    // mutual-interest title, no undo action, on the face's plain key.
    if (saved.mutual === true) {
      return {
        title: t("decisions:decided.matchMutual", { companyName }),
        dedupeKey: "search-job-saved",
      };
    }
    // Interested undoes by APPENDING `withdrawn` (docs/decisions/0138 —
    // compensation, never erasure); the ledger keeps both rows, and a card
    // the interest folded reopens with the withdrawal.
    return {
      title: t("search:job.interestedToast"),
      dedupeKey: "search-job-interested",
      durationMs: UNDO_TOAST_MS,
      action: { label: t("common:action.undo"), onClick: () => undo("undo-interest") },
    };
  }
  if (saved.verb === "passed") {
    // A pass that answered the company's proposal is final (D-059): the way
    // back is this page's own action to express interest.
    if (saved.final === true) {
      return { title: t("search:job.passedToast"), dedupeKey: "search-job-saved" };
    }
    // The pass's undo reopens the card and nothing else (ADR-0138's table).
    return {
      title: t("search:job.passedToast"),
      dedupeKey: "search-job-passed",
      durationMs: UNDO_TOAST_MS,
      action: { label: t("common:action.undo"), onClick: () => undo("undo-pass") },
    };
  }
  if (saved.verb === "reopened") {
    return { title: t("search:job.passUndoneToast"), dedupeKey: "search-job-saved" };
  }
  // verb === "withdrawn": the interested undo's completion — a non-undo
  // notice sharing the face's plain dedupe key.
  return { title: t("search:job.interestedUndoneToast"), dedupeKey: "search-job-saved" };
}
