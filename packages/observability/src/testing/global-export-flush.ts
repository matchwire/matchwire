/**
 * The description of the registered symbol under which the
 * `GLOBAL_EXPORT_PREAMBLE` leaves, on `globalThis`, a function that flushes
 * the provider it registered. A probe script calls it before it exits —
 * `await globalThis[Symbol.for(GLOBAL_EXPORT_FLUSH)]?.()` — and under any
 * other preamble there is nothing to call.
 */
export const GLOBAL_EXPORT_FLUSH = "@matchwire/observability/testing.flush-global-export";
