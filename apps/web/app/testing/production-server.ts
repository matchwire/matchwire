import { type ChildProcess, execSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Boot the REAL production artifact — the built server bundle under the app's
 * own server (`server.ts`), `NODE_ENV=production` — in a child process,
 * exactly like the Railway `start` script (minus Sentry, which is DSN-gated
 * anyway). Production-only boot failures do not reproduce under vitest's own
 * module graph.
 */

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, "..", "..");
const repoRoot = resolve(webRoot, "..", "..");
export const serverBundle = join(webRoot, "build", "server", "index.js");
const READY_PROBE_TIMEOUT_MS = 2_000;
const READY_POLL_INTERVAL_MS = 300;

/**
 * The regression tests must run against a build artifact. If it is missing
 * (a bare `pnpm test` before any build), build it here rather than skipping.
 * In CI and `pnpm check` the build step precedes tests,
 * so this is a no-op there.
 */
export function ensureServerBundle(): void {
  if (existsSync(serverBundle)) return;
  execSync("pnpm exec turbo run build --filter=@matchwire/web", {
    cwd: repoRoot,
    stdio: "inherit",
  });
}

/**
 * A production-shaped env for the child: NODE_ENV=production, both realm auth
 * secrets present so DATABASE_URL remains the only variable under test, and
 * DATABASE_URL is included only when given. The listener is the kernel's
 * choice on the loopback address (`PORT=0`, `HOST=127.0.0.1`): the child
 * reports the port it bound (`listeningOrigin`), so no number is chosen here
 * and handed over for the child to bind later.
 */
export function productionEnv(databaseUrl?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "production",
    MW_AUTH_SECRET_CANDIDATE: "boot-candidate-auth-secret",
    MW_AUTH_SECRET_STAFF: "boot-staff-auth-secret",
    PORT: "0",
    HOST: "127.0.0.1",
  };
  // Never inherit these from the vitest process — the test controls them.
  delete env.DATABASE_URL;
  delete env.NODE_OPTIONS;
  if (databaseUrl !== undefined) env.DATABASE_URL = databaseUrl;
  return env;
}

/** Boot the built bundle like production does: the image's `CMD`, verbatim. */
export function spawnProductionServer(env: NodeJS.ProcessEnv): ChildProcess {
  return spawn(process.execPath, ["--experimental-strip-types", "server.ts"], {
    cwd: webRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export interface ExitResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Wait for the child to exit, killing it (and failing) past the deadline. */
export async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<ExitResult> {
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += String(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += String(chunk);
  });
  return await new Promise<ExitResult>((resolvePromise) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolvePromise({ code: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    // spawn failure (e.g. missing bin) emits `error`, never `exit` — surface
    // it as a fast non-zero result instead of an unhandled exception.
    child.on("error", (error) => {
      clearTimeout(timer);
      stderr += `\nspawn error: ${String(error)}`;
      resolvePromise({ code: -1, stdout, stderr, timedOut: false });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr, timedOut: false });
    });
  });
}

const LISTENING = /^\[web\] listening on (http:\/\/127\.0\.0\.1:\d+)$/m;

/**
 * The origin `server.ts` prints from its listen callback, read from the
 * child's stdout. The child chose the port (`PORT=0`), so this line is the
 * only place the number exists; the stream keeps draining after the match,
 * and the promise never settles when the line never comes — race it with
 * the child's exit, as `waitForReady` does.
 */
export function listeningOrigin(child: ChildProcess): Promise<string> {
  return new Promise((resolvePromise) => {
    let seen: string | undefined = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      if (seen === undefined) return;
      seen += String(chunk);
      const match = LISTENING.exec(seen);
      if (match === null) return;
      seen = undefined;
      resolvePromise(match[1] as string);
    });
  });
}

/**
 * The child's origin once it answers HTTP there: the port it reports, then
 * one answered request. Fails with the child's output when it exits first
 * or never reports within the budget.
 */
export async function waitForReady(child: ChildProcess, timeoutMs: number): Promise<string> {
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += String(chunk);
  });
  let exited: number | null | undefined;
  child.on("exit", (code) => {
    exited = code;
  });
  child.on("error", (error) => {
    exited = -1;
    stderr += `\nspawn error: ${String(error)}`;
  });
  let origin: string | undefined;
  void listeningOrigin(child).then((reported) => {
    origin = reported;
  });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (exited !== undefined) {
      throw new Error(`production server exited early (code ${exited}). stderr:\n${stderr}`);
    }
    if (origin !== undefined) {
      try {
        await fetch(`${origin}/`, { signal: AbortSignal.timeout(READY_PROBE_TIMEOUT_MS) });
        return origin; // any HTTP answer means the server is up
      } catch {
        /* not yet */
      }
    }
    await new Promise((r) => setTimeout(r, READY_POLL_INTERVAL_MS));
  }
  child.kill("SIGKILL");
  throw new Error(`production server not ready within ${timeoutMs}ms. stderr:\n${stderr}`);
}
