import { act, useState } from "react";
import { type Mock, vi } from "vitest";

/** One write a stepped fetcher sent, and the hands that answer it. */
export interface SteppedSend {
  payload: Record<string, string>;
  /** The answer arrives while the page's read is still out (`loading`). */
  load: (data: unknown) => Promise<void>;
  /** The read is back: the fetcher is idle with the answer it holds. */
  settle: () => Promise<void>;
  /** `load` then `settle`. */
  answer: (data: unknown) => Promise<void>;
}

/** Every write the stepped fetchers sent, in order. A test empties it before it mounts. */
export const steppedSends: SteppedSend[] = [];

/** Called with each submit's arguments, as `fetcher.submit` was. */
export const steppedSubmit: Mock<(payload: Record<string, string>, options?: unknown) => void> =
  vi.fn();

/**
 * A `useFetcher` stand-in whose state moves: a submit is out (`submitting`)
 * until the test answers it, and the answer passes through `loading` (the
 * page's read after a write, `data` already set) before it lands as the idle
 * fetcher's `data`. Mock `react-router`'s `useFetcher` with it to hold an answer while
 * the next press is made.
 */
export function useSteppedFetcher(): {
  state: "idle" | "loading" | "submitting";
  data: unknown;
  submit: (payload: Record<string, string>, options?: unknown) => void;
} {
  const [face, setFace] = useState<{ state: "idle" | "loading" | "submitting"; data: unknown }>({
    state: "idle",
    data: undefined,
  });
  return {
    ...face,
    submit: (payload, options) => {
      steppedSubmit(payload, options);
      setFace((current) => ({ ...current, state: "submitting" }));
      const load = async (data: unknown) => {
        await act(async () => setFace({ state: "loading", data }));
      };
      const settle = async () => {
        await act(async () => setFace((current) => ({ ...current, state: "idle" })));
      };
      steppedSends.push({
        payload,
        load,
        settle,
        answer: async (data) => {
          await load(data);
          await settle();
        },
      });
    },
  };
}
