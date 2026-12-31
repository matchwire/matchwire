/**
 * The record of a request a rate limit let through because its store could
 * not count: the store threw, or the limiter stopped waiting for it. Where
 * letting the request through is the decided behaviour, this record is how an
 * operator learns that the limit is not being applied (ADR-0267 for the
 * backend, ADR-0268 for the web app).
 *
 * Some of these limits run before the caller is known, so anyone can make the
 * requests. The record is therefore held to one per interval and carries a
 * count instead of being written per request, and it holds nothing a request
 * supplied: no URL, no route, no path value, no query, no client IP, no
 * credential.
 *
 * The two headlines and the cause names are what an operator greps for:
 * adding a cause is free, renaming or removing one changes a contract.
 */

/** Why the request was let through uncounted. A closed vocabulary. */
export type RateLimitFailOpenCause =
  /** `limiter.limit` threw. */
  | "error"
  /** `limiter.limit` stopped waiting for its store and answered "allowed". */
  | "timeout";

/** At most one record of passing, and one of the store's return, per this long. */
export const RATE_LIMIT_FAIL_OPEN_RECORD_INTERVAL_MS = 5 * 60 * 1000;

/**
 * The error tracker's capture, as the process hands it in. Structural, so the
 * Sentry SDK's namespace function fits as it is; whatever it returns is
 * discarded.
 */
export type CaptureException = (
  error: unknown,
  context?: { tags?: Record<string, string> },
) => unknown;

export interface RateLimitFailOpenRecorder {
  /** The limiter threw `error`, and the request is being let through. */
  storeFailed(error: unknown): void;
  /** The limiter stopped waiting for its store, and the request is being let through. */
  storeTimedOut(): void;
  /** The limiter answered from its store — allowed or over the limit. */
  storeAnswered(): void;
}

/**
 * How the process folds an error into the lines of one stderr record. Handed
 * in because the fold every server process shares lives in a package this one
 * cannot depend on.
 */
export type ErrorLines = (error: unknown) => string[];

function writeStderr(lines: string[]): void {
  try {
    console.error(lines.join("\n"));
  } catch {
    // Nothing is left to report to.
  }
}

/**
 * One recorder. Its state lives here, per call, so two recorders in one
 * process never read each other's counts. It keeps no timer: the clock is
 * read when a request arrives.
 *
 * - Every request let through adds one to a count.
 * - When none has been recorded yet, or the last record of passing is an
 *   interval old, that request writes the record — `console.error` once and
 *   `captureException` once — with the count, which then starts again.
 * - The first answer from the store after such a record writes one line
 *   saying so, with the count since that record. It is written to stderr
 *   only, and not again until the next record of passing.
 *
 * None of the three methods throws or rejects: a console that throws, a
 * tracker that throws and a tracker whose promise rejects all stay inside, so
 * recording cannot change what the request is about to get.
 */
export function createRateLimitFailOpenRecorder(
  errorLines: ErrorLines,
  captureException?: CaptureException,
): RateLimitFailOpenRecorder {
  function foldedLines(error: unknown): string[] {
    try {
      return errorLines(error);
    } catch {
      // A value whose own accessors throw: the headline is still written.
      return [];
    }
  }

  /** Requests let through since the last record of either kind. */
  let passed = 0;
  let lastRecordAt: number | undefined;
  /** A record of passing was written and the store's return has not been. */
  let returnOwed = false;

  function letThrough(cause: RateLimitFailOpenCause, error: unknown): void {
    passed += 1;
    const now = Date.now();
    const due =
      lastRecordAt === undefined ||
      now - lastRecordAt >= RATE_LIMIT_FAIL_OPEN_RECORD_INTERVAL_MS ||
      // The wall clock was set back: do not stay silent until it catches up.
      now < lastRecordAt;
    if (!due) return;
    const count = passed;
    passed = 0;
    lastRecordAt = now;
    returnOwed = true;
    writeStderr([`rate limit fail-open: ${cause} passed=${count}`, ...foldedLines(error)]);
    if (captureException === undefined) return;
    try {
      const sent = captureException(error, { tags: { rate_limit_fail_open: cause } });
      // A tracker that answers a promise: its rejection is held here.
      Promise.resolve(sent).catch(() => {});
    } catch {
      // The stderr line above is the record.
    }
  }

  return {
    storeFailed(error) {
      letThrough("error", error);
    },
    storeTimedOut() {
      letThrough("timeout", new Error("rate limit store did not answer in time"));
    },
    storeAnswered() {
      if (!returnOwed) return;
      const count = passed;
      passed = 0;
      returnOwed = false;
      writeStderr([`rate limit fail-open ended passed=${count}`]);
    },
  };
}
