import { createRequire } from "node:module";

/** The compiler's namespace as a type; `typeof import()` loads nothing. */
export type TypeScript = typeof import("typescript");

let compiler: TypeScript | undefined;

/**
 * Load TypeScript only when an AST is needed to keep it off the CLI startup path.
 * `confirmCause` needs a synchronous result (ADR-0178).
 */
export function typescript(): TypeScript {
  compiler ??= createRequire(import.meta.url)("typescript") as TypeScript;
  return compiler;
}
