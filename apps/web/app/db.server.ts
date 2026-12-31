/**
 * Fail fast on DATABASE_URL at boot. The web tier is a direct DB client
 * (ADR-0077): a production boot without `DATABASE_URL` must fail the deploy
 * loudly, not 500 on every DB-touching request while the platform reports
 * the service healthy (the v1.102.0 incident — nine releases of silent 500s).
 *
 * Lives web-local on purpose: putting the guard in `packages/db` would change
 * import-time behavior for backend/worker/scripts too; those tiers wire env
 * differently and fail on their own terms.
 */

export interface DatabaseUrlEnv {
  NODE_ENV?: string;
  DATABASE_URL?: string;
}

/**
 * Pure check: production requires a non-empty DATABASE_URL. The message is
 * the only repair step an operator sees at a stopped server, so it is built
 * from constants and never holds any part of a value.
 */
export function requireDatabaseUrl(env: DatabaseUrlEnv): void {
  const url = env.DATABASE_URL;
  if (url !== undefined && url !== "") return;
  if (env.NODE_ENV !== "production") return;
  const found = url === undefined ? "DATABASE_URL is not set" : "DATABASE_URL is set but empty";
  throw new Error(
    `${found}, so the web server will not start in production. ` +
      "Set DATABASE_URL in the environment of the web process to the connection URL of the " +
      "PostgreSQL database that the migrations ran against, in the form " +
      "postgresql://USER:PASSWORD@HOST:PORT/DATABASE. " +
      "docker/compose.yaml passes the URL of its bundled database to web when you leave the " +
      "variable unset; set it only to use your own PostgreSQL. " +
      "If you start the web server another way, pass the variable to that process yourself. " +
      "See docker/README.md.",
  );
}

// Boot-time fail-fast — evaluated at server-bundle load via the
// side-effect import in entry.server.tsx. dev/test keep lazy resolution.
if (process.env.NODE_ENV === "production") {
  requireDatabaseUrl(process.env);
}

// The `@matchwire/db` write choke points enqueue via raw SQL
// `graphile_worker.add_job` inside their own transaction — the queue schema
// must exist before the first write, and the web tier is a direct DB writer
// (ADR-0077). Idempotent, once per process at server-bundle load. Skipped
// under Vitest (the @matchwire/db test harness pre-installs the schema in
// its template database). Failure is fatal
// in production (a deploy that cannot install the queue schema must fail
// loudly), warn-and-continue otherwise — the VRT lane deliberately boots on
// parseable dummy env with NO Postgres (playwright.vrt.config.ts), and a
// DB-free dev boot cannot commit a write anyway, so "schema before the
// first write" still holds wherever a write can happen.
//
// The bootstrap opens a connection pool of its own (`@matchwire/jobs`'
// WorkerUtils) that nothing in the web tier uses again, so it is released
// here: left open, its idle connection keeps a server that is told to stop
// for the first ten seconds after boot (server.ts).
if (process.env.DATABASE_URL && process.env.NODE_ENV !== "test") {
  const { ensureWorkerSchema, releaseWorkerUtils } = await import("@matchwire/jobs");
  try {
    await ensureWorkerSchema();
  } catch (error) {
    if (process.env.NODE_ENV === "production") throw error;
    console.warn(
      "graphile_worker schema bootstrap skipped (database unreachable — expected on DB-free lanes like VRT):",
      error instanceof Error ? error.message : error,
    );
  } finally {
    await releaseWorkerUtils();
  }
}
