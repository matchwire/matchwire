import type { OccupationSemanticHitWire } from "@matchwire/schema";

/** What `/api/occupation-suggestions` answers: the candidates, and the title they are for. */
export interface TitleSuggestions {
  title: string;
  hits: OccupationSemanticHitWire[];
}

/**
 * The one answer the brief page holds while its editor is rebuilt.
 *
 * A save bumps the posting's version and the page mounts a new editor, which
 * holds no answer of its own. The page hands that editor the answer the
 * last one read, and the editor takes it only as the answer to the title it
 * now shows: the same posting, the same language and the same title, or
 * nothing. A title someone else saved, another posting and another language
 * are all read afresh.
 *
 * The page owns the carry and makes one per mount, so leaving the page
 * drops it. It holds what the read answered and never a draft.
 */
export interface TitleSuggestionCarry {
  /** Keeps the answer just read for this posting in this language; `undefined` — a read that failed — drops what was held. */
  keep(seat: { jobId: string; locale: string }, answer: TitleSuggestions | undefined): void;
  /** The held answer when it is this posting's, in this language, for exactly this title. */
  held(lock: { jobId: string; locale: string; title: string }): TitleSuggestions | undefined;
}

export function createTitleSuggestionCarry(): TitleSuggestionCarry {
  let kept: { jobId: string; locale: string; answer: TitleSuggestions } | undefined;
  return {
    keep(seat, answer) {
      kept = answer === undefined ? undefined : { jobId: seat.jobId, locale: seat.locale, answer };
    },
    held(lock) {
      return kept !== undefined &&
        kept.jobId === lock.jobId &&
        kept.locale === lock.locale &&
        kept.answer.title === lock.title
        ? kept.answer
        : undefined;
    },
  };
}
