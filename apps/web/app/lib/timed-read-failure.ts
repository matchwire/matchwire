import { useRef } from "react";
import { isReadFailed, isTimedReadFailed, type ReadFailed } from "./transport-failure";

/**
 * What a part of a page says of its read's latest answer (design README §8,
 * D-295). A read somebody pressed for — an opening, a hand that reads again,
 * other criteria, a re-read behind a write — is spoken for when it fails. A
 * read the page's clock started is nobody's press (`ReadFailed.timed`, the
 * guard's mark): the part was not asked anything, so
 *
 * - with content on show, the failure is no news — the content stays and
 *   nothing is said;
 * - with a failure already spoken, the part's face stays as it is — the same
 *   answer is still the one spoken for, so nothing is drawn or announced
 *   again;
 * - with nothing on show and nothing said, it is told like any other: the
 *   guard cannot tell the clock's read from one a person started in the same
 *   instant, and an opened part that is empty and silent would say nothing
 *   at all.
 *
 * `pressed` is the answer to the part's own hand ("read again"): that one is
 * spoken for whatever the clock was doing when it failed.
 */
export function heardReadFailure(
  answer: unknown,
  {
    spoken,
    hasContent,
    pressed,
  }: {
    /** The failure the part was speaking for before this answer, or `null`. */
    spoken: ReadFailed | null;
    /** The part has content of this read on show. */
    hasContent: boolean;
    /** This answer is the one a press of the part's own hand was waiting for. */
    pressed: boolean;
  },
): ReadFailed | null {
  if (!isReadFailed(answer)) return null;
  if (pressed || !isTimedReadFailed(answer)) return answer;
  if (spoken !== null) return spoken;
  return hasContent ? null : answer;
}

const NO_ANSWER = Symbol("no answer");

/**
 * {@link heardReadFailure} for a part that keeps its own hold on a fetcher's
 * answer: remembers what it last spoke for and which answer its hand was
 * pressed over. `scope` names the read — a part handed another read keeps
 * nothing of the last one's. `settled` is false while a read is on its way.
 * Written during render, like the holds of the parts that use it: every pass
 * over the same answer returns the same failure.
 */
export function useHeardReadFailure(
  answer: unknown,
  { scope, hasContent, settled }: { scope: string; hasContent: boolean; settled: boolean },
): {
  /** The failure the part speaks for, or `null`. */
  failure: ReadFailed | null;
  /** The part's own hand was pressed: the next answer is that press's. */
  press: () => void;
} {
  const held = useRef<{
    scope: string;
    spoken: ReadFailed | null;
    pressedOver: unknown;
    pressAnswer: unknown;
  }>({ scope, spoken: null, pressedOver: NO_ANSWER, pressAnswer: NO_ANSWER });
  if (held.current.scope !== scope) {
    held.current = { scope, spoken: null, pressedOver: NO_ANSWER, pressAnswer: NO_ANSWER };
  }
  const hold = held.current;
  if (hold.pressedOver !== NO_ANSWER && settled && answer !== hold.pressedOver) {
    hold.pressAnswer = answer;
    hold.pressedOver = NO_ANSWER;
  }
  const failure = heardReadFailure(answer, {
    spoken: hold.spoken,
    hasContent,
    pressed: answer === hold.pressAnswer,
  });
  hold.spoken = failure;
  const latest = useRef(answer);
  latest.current = answer;
  return {
    failure,
    press: () => {
      held.current.pressedOver = latest.current;
    },
  };
}
