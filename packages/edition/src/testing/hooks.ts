import type { AfterCommitHook, BeforeWriteHook, WriteVerdict } from "../slots/hooks";

/**
 * One before-write hook to put in a bundle: `[oneBeforeWriteHook()]`. Its id is
 * always `test-ee-before-write`; `check` records each input in `calls`, in call
 * order, and answers `verdict` — `{ ok: true }` unless a refusal is passed.
 * `TInput` and `TCode` are those of the slot it is registered for.
 */
export function oneBeforeWriteHook<TInput, TCode extends string = string>(
  verdict: WriteVerdict<TCode> = { ok: true },
): BeforeWriteHook<TInput, TCode> & { readonly calls: readonly TInput[] } {
  const calls: TInput[] = [];
  return {
    id: "test-ee-before-write",
    check: async (input) => {
      calls.push(input);
      return verdict;
    },
    calls,
  };
}

/**
 * One after-commit hook to put in a bundle: `[oneAfterCommitHook()]`. Its id is
 * always `test-ee-after-commit`; `run` records each input in `calls`, in call
 * order, and does nothing else. `TInput` is that of the slot it is registered
 * for.
 */
export function oneAfterCommitHook<TInput>(): AfterCommitHook<TInput> & {
  readonly calls: readonly TInput[];
} {
  const calls: TInput[] = [];
  return {
    id: "test-ee-after-commit",
    run: async (input) => {
      calls.push(input);
    },
    calls,
  };
}
