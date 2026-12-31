import { expect, type Page } from "@playwright/test";

/**
 * Cold-boot navigation resilience. On a cold Vite dev boot, a dep
 * the client optimizer first registers mid-session broadcasts a full page
 * reload that aborts whatever navigation is in flight — Playwright reports
 * the abort as `net::ERR_ABORTED`. The warmup walk flushes most dep
 * discovery, but a re-optimization can complete AFTER its clean pass and
 * shoot down the next navigation, so the prime walks themselves must absorb
 * the abort. The VRT lane runs `retries: 0` by design (the
 * `updateSnapshots: "missing"` self-heal trap), so setup cannot lean on lane
 * retries. Only `net::ERR_ABORTED` is retried — anything else (timeout,
 * connection refused) is a real failure and is rethrown untouched.
 *
 * The page parameters are structural slices of `Page` so `node --test` unit
 * tests can drive the retry logic with fake pages (no browser).
 */

/** Playwright reports a dev-server-aborted navigation with this code. */
const ABORT_MARKER = "net::ERR_ABORTED";

/** Bounded: a cold-compile abort clears within a re-goto or two; more means something is truly wrong. */
const DEFAULT_ATTEMPTS = 3;

/** How long one walk waits for the landing URL before the next attempt. */
const DEFAULT_LANDING_TIMEOUT_MS = 5_000;

function isAbortedNavigation(error: unknown): boolean {
  return error instanceof Error && error.message.includes(ABORT_MARKER);
}

async function retryAbortedNavigation(navigate: () => Promise<unknown>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await navigate();
      return;
    } catch (error) {
      if (attempt >= DEFAULT_ATTEMPTS || !isAbortedNavigation(error)) throw error;
    }
  }
}

/** `page.goto(url)` retrying (bounded) as long as the failure is `net::ERR_ABORTED`. */
export async function gotoToleratingAbort(
  page: { goto(url: string): Promise<unknown> },
  url: string,
): Promise<void> {
  await retryAbortedNavigation(() => page.goto(url));
}

/** `page.reload()` retrying (bounded) as long as the failure is `net::ERR_ABORTED`. */
export async function reloadToleratingAbort(page: { reload(): Promise<unknown> }): Promise<void> {
  await retryAbortedNavigation(() => page.reload());
}

/** Structural slice of `Page` for {@link retryUntilLanded} (fake-page testable). */
export interface LandingPage {
  waitForURL(url: RegExp, options?: { timeout?: number }): Promise<void>;
}

export interface LandingOptions {
  /** Walk attempts before falling through to the final assertion. */
  attempts?: number;
  /** Per-attempt landing wait — short, because a fresh walk beats a long hang. */
  timeout?: number;
  /**
   * Final confirmation when every attempt missed the landing; defaults to the
   * `toHaveURL` assertion on the real page. Injectable so fake-page unit
   * tests can observe the fall-through.
   */
  assertLanded?: () => Promise<void>;
}

/**
 * Run `walk` (a fill+submit dance) until the page lands on `landing`. On a
 * fresh Vite boot, a late route-graph compile can replace the document after
 * a fill or before a locator resolves. Rerunning the complete walk on the
 * settled document recovers this bounded cold-start failure. Retries use a short
 * `waitForURL`; only the final fall-through asserts, so a green first pass
 * adds zero waiting.
 */
export async function retryUntilLanded(
  page: LandingPage,
  walk: () => Promise<void>,
  landing: RegExp,
  options: LandingOptions = {},
): Promise<void> {
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  const timeout = options.timeout ?? DEFAULT_LANDING_TIMEOUT_MS;
  let landed = false;
  for (let attempt = 0; attempt < attempts && !landed; attempt += 1) {
    try {
      await walk();
    } catch (error) {
      if (attempt === attempts - 1) throw error;
      continue;
    }
    landed = await page
      .waitForURL(landing, { timeout })
      .then(() => true)
      .catch(() => false);
  }
  if (landed) return;
  // Production callers always pass a real Page; the structural parameter
  // exists only so unit tests can drive the loop with a fake (which injects
  // its own assertLanded).
  const assertLanded = options.assertLanded ?? (() => expect(page as Page).toHaveURL(landing));
  await assertLanded();
}
