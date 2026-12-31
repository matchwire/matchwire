/**
 * Process-wide edition state, backed by `globalThis` under a `Symbol.for` key.
 *
 * Module duplication is a real, observed condition in this repo: apps/web's SSR
 * bundle inlines workspace packages while the `--import` preload path loads the
 * node_modules copy — two evaluations of this module can coexist in one
 * process. A module-scope singleton would split the registry into "registered
 * but invisible" halves (the worst, silent failure mode for an EE that looks
 * loaded but is never consulted). `Symbol.for` resolves to the same key in the
 * process-global symbol registry from every copy, so all evaluations share one
 * state. See docs/decisions/0037.
 */

/** Which edition this process runs: the AGPL core alone, or core + loaded EE. */
export type Edition = "community" | "ee";

export interface EditionState {
  /** Undefined until the loader completes — reads before that are hard errors. */
  edition: Edition | undefined;
  /**
   * Single-flight marker: the first `loadEdition()` call stores its promise
   * here; every later call returns the same promise (idempotency across dev
   * re-evaluation). A failed load stays failed for the process lifetime — the
   * boot it aborted has already crashed.
   */
  loadPromise: Promise<void> | undefined;
  /** Registered extension implementations, keyed by the slot's `Symbol.for` key. */
  extensions: Map<symbol, unknown>;
}

const STATE_KEY = Symbol.for("matchwire.edition.state.v1");

type EditionGlobal = { [key: symbol]: EditionState | undefined };

/** The one shared state, lazily created on `globalThis`. */
export function editionState(): EditionState {
  const globals = globalThis as EditionGlobal;
  const existing = globals[STATE_KEY];
  if (existing !== undefined) return existing;
  const created: EditionState = {
    edition: undefined,
    loadPromise: undefined,
    extensions: new Map(),
  };
  globals[STATE_KEY] = created;
  return created;
}

/** Test-only (re-exported via `@matchwire/edition/testing`): drop the shared state. */
export function deleteEditionState(): void {
  delete (globalThis as EditionGlobal)[STATE_KEY];
}
