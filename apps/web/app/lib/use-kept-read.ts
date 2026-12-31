import { useEffect, useRef, useState } from "react";
import { heardReadFailure } from "./timed-read-failure";
import { isReadFailed, type ReadFailed } from "./transport-failure";

/**
 * A vessel's hold on a read it keeps resident — a decision card's stacked
 * panel, its proposal picker (design README §8, D-295). The router replaces a
 * fetcher's data with each answer, a failed one included (`ReadFailed`, the
 * read route's `guardRead`), and re-reads a resident fetcher behind every
 * write on the page whether its vessel is open or not (D-241). So the vessel
 * keeps the last content that arrived and is never handed the failure as
 * content; what it is handed instead is the failure to speak for:
 *
 * - open, and the read just failed — `failure`, with or without content
 *   under it;
 * - closed — nothing: nobody is looking;
 * - opened while the last answer is a failure nobody was told of (it arrived
 *   while closed, or was told before the vessel was closed) — the read is
 *   made once more, and until that answer arrives the old failure is not
 *   spoken: content if there is any, the pending treatment if not.
 *
 * A read starts on opening (when there is no content yet, or only a failed
 * answer), on `retry`, and when the router re-reads; never while standing
 * still. A re-read of the router's that fails while a failure is already
 * spoken is the same outage: the answer spoken for changes only behind a
 * press of `retry`, so the Banner announces once per press.
 *
 * A re-read the page's clock started (`ReadFailed.timed`) is nobody's press:
 * over content it is not spoken at all, open or not, and the content stays
 * as it is; over a failure already spoken it changes nothing. With nothing
 * to show it is told like any other, and the answer to a press of `retry` is
 * always that press's (`heardReadFailure`).
 *
 * `readKey` names the read. A vessel that is handed another read — the same
 * panel opened from another card — keeps nothing of the last one.
 */
export interface KeptRead<T> {
  /** The last content that arrived; never the failed answer. */
  data: T | undefined;
  /** The failed answer the open vessel speaks for, or `null`. */
  failure: ReadFailed | null;
  reading: boolean;
  /** Nothing to show and nothing to say yet: the vessel's pending treatment. */
  pending: boolean;
  /** Reads again — the Banner's one hand. */
  retry: () => void;
}

export function useKeptRead<T>(
  fetcher: { state: "idle" | "loading" | "submitting"; data: T | ReadFailed | undefined },
  {
    readKey,
    open,
    read,
    onReadAgain,
  }: {
    /** The read's identity: the fetcher's key, or whatever the vessel's one read is of. */
    readKey: string;
    /** The vessel is on screen. */
    open: boolean;
    /** Starts the vessel's one read; `null` when there is nothing to ask for. */
    read: (() => void) | null;
    /**
     * A read `retry` started arrived and the Banner left with the pressed
     * button: the vessel puts the focus where its opening would.
     */
    onReadAgain: () => void;
  },
): KeptRead<T> {
  // `useFetcher` follows a changed key one render pass late: the pass that
  // first sees another read is still handed the last read's fetcher, and is
  // drawn again at once. Nothing is taken from the fetcher on that pass.
  const [bound, setBound] = useState(readKey);
  const own = bound === readKey;
  if (!own) setBound(readKey);
  const answer = own ? fetcher.data : undefined;
  const reading = own && fetcher.state !== "idle";
  const arrived = answer !== undefined && !isReadFailed(answer) ? answer : undefined;
  const failed = isReadFailed(answer) ? answer : null;

  const [held, setHeld] = useState<Held<T>>(() => holdOf(readKey, open, arrived, failed));
  let now = held;
  if (own) {
    if (now.readKey !== readKey) now = holdOf(readKey, open, arrived, failed);
    // The failure standing when the vessel is opened is not one this opening
    // was told of: the opening reads again and stays silent about it.
    else if (now.open !== open) now = { ...now, open, unheard: open ? failed : null };
    if (arrived !== undefined && now.data !== arrived) now = { ...now, data: arrived };
    // The first answer after a press of `retry` is that press's.
    if (now.pressedOver !== NO_ANSWER && !reading && answer !== now.pressedOver) {
      now = { ...now, pressedOver: NO_ANSWER, pressAnswer: answer };
    }
    const standing = heardReadFailure(answer, {
      spoken: now.spoken,
      hasContent: now.data !== undefined,
      pressed: answer === now.pressAnswer,
    });
    const told = open && standing !== now.unheard ? standing : null;
    if (told === null) {
      if (now.spoken !== null) now = { ...now, spoken: null };
    } else if (now.spoken === null || (now.spoken !== told && now.spokenAt !== now.presses)) {
      now = { ...now, spoken: told, spokenAt: now.presses };
    }
    if (now !== held) setHeld(now);
  }
  const data = own ? now.data : undefined;
  const failure = own ? now.spoken : null;

  // One read per opening, and only when there is nothing but a failure (or
  // nothing at all) to show: content that arrived is never re-read by
  // opening, and a failure told while open is re-read by its hand alone.
  const readRef = useRef(read);
  readRef.current = read;
  const idle = !reading;
  const hasContent = arrived !== undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: an opening of a read is the one trigger; the fetcher's state at that instant is read, not followed
  useEffect(() => {
    if (!open || !idle || hasContent) return;
    readRef.current?.();
  }, [open, readKey]);

  /** The read `retry` was last pressed for, until its answer is acted on. */
  const pressedFor = useRef<string | null>(null);
  const retry = () => {
    if (read === null || reading) return;
    pressedFor.current = readKey;
    setHeld((last) => ({ ...last, presses: last.presses + 1, pressedOver: answer }));
    read();
  };
  const failureStands = failure !== null;
  const onReadAgainRef = useRef(onReadAgain);
  onReadAgainRef.current = onReadAgain;
  useEffect(() => {
    if (failureStands || pressedFor.current === null) return;
    const pressed = pressedFor.current;
    pressedFor.current = null;
    // The Banner also leaves when the vessel is closed over it, or handed
    // another read: no focus is owed then.
    if (open && pressed === readKey) onReadAgainRef.current();
  }, [failureStands, open, readKey]);

  return { data, failure, reading, pending: data === undefined && failure === null, retry };
}

/** What a vessel holds of one read. */
interface Held<T> {
  readKey: string;
  open: boolean;
  /** The last content that arrived. */
  data: T | undefined;
  /** The failure that stood when the vessel was opened. */
  unheard: ReadFailed | null;
  /** The failure spoken for, and the count of presses it was spoken at. */
  spoken: ReadFailed | null;
  spokenAt: number;
  /** How many times `retry` was pressed. */
  presses: number;
  /** The answer that stood when `retry` was last pressed, until the press's own answer arrives. */
  pressedOver: unknown;
  /** The answer the last press of `retry` brought. */
  pressAnswer: unknown;
}

const NO_ANSWER = Symbol("no answer");

function holdOf<T>(
  readKey: string,
  open: boolean,
  arrived: T | undefined,
  standing: ReadFailed | null,
): Held<T> {
  return {
    readKey,
    open,
    data: arrived,
    unheard: standing,
    spoken: null,
    spokenAt: 0,
    presses: 0,
    pressedOver: NO_ANSWER,
    pressAnswer: NO_ANSWER,
  };
}
