/**
 * The bundle's own `closeDb`, from the server entry module it exports
 * (`build.entry.module`, app/entry.server.tsx). The bundle carries its own
 * copy of `@matchwire/db`: the pool the app's requests opened lives in that
 * copy, and an `import` of the package from outside the bundle would reach a
 * second copy whose pool is empty. A build without the export refuses the
 * boot — a server that closes nothing would only show as a slow exit.
 */
export function bundledCloseDb(entryModule: unknown): () => Promise<void> {
  const closeDb = (entryModule as { closeDb?: unknown } | null | undefined)?.closeDb;
  if (typeof closeDb !== "function") {
    throw new Error(
      "the server build's entry module exports no closeDb — app/entry.server.tsx must export it, " +
        "or the database pool keeps this process for ten seconds after it stops",
    );
  }
  return closeDb as () => Promise<void>;
}
