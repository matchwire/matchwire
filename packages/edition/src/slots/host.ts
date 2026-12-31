/**
 * The host services — what the booting process hands a loaded EE module as the
 * second argument of `register(registry, host)`: a way to report an error or a
 * message, and a logger. The module keeps the object in its own closure and
 * calls it from whatever it registered, so it never depends on an
 * observability SDK itself; the process that initialized one connects it here.
 *
 * Not a slot: nothing is registered, and the core never reads these back. Core
 * code keeps calling its own SDK directly (see ../../README.md).
 */

/**
 * What a report may carry. Exactly these three keys travel to the tracker —
 * anything else on the object is dropped, so a module cannot lean on one SDK's
 * vocabulary.
 *
 * `tags` and `contexts` hold opaque identifiers and counts only, never a
 * person's data: the event scrubbers the hosts install do not pattern-scrub
 * them.
 */
export interface HostReportContext {
  /** Flat, searchable labels. */
  tags?: Readonly<Record<string, string | number | boolean>>;
  /** Named plain objects shown beside the event. */
  contexts?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Severity of the report; the tracker's own default applies when omitted. */
  level?: "info" | "warning" | "error";
}

/**
 * The services themselves. Every method returns nothing, never throws and
 * never waits for delivery, so a caller needs neither `await` nor `try`.
 *
 * There is no `info`: on the stdio transport standard output is the protocol
 * wire, so a module is never handed a way to write to it.
 */
export interface HostServices {
  captureException(error: unknown, context?: HostReportContext): void;
  captureMessage(message: string, context?: HostReportContext): void;
  readonly logger: {
    warn(message: string, ...details: unknown[]): void;
    error(message: string, ...details: unknown[]): void;
  };
}

/**
 * The two functions a host connects the services to. An error-tracking SDK's
 * namespace fits as it is; this package depends on none. Whatever the
 * functions return is discarded.
 */
export interface HostTracker {
  captureException(error: unknown, context?: HostReportContext): unknown;
  captureMessage(message: string, context?: HostReportContext): unknown;
}

/** A copy carrying the three contract keys only; `undefined` when there is nothing to copy. */
function narrowContext(context: HostReportContext | undefined): HostReportContext | undefined {
  // The module on the other side is dynamically imported, so the static type
  // is a promise, not a guarantee.
  if (context === undefined || context === null || typeof context !== "object") return undefined;
  const narrowed: HostReportContext = {};
  if (context.tags !== undefined) narrowed.tags = context.tags;
  if (context.contexts !== undefined) narrowed.contexts = context.contexts;
  if (context.level !== undefined) narrowed.level = context.level;
  return narrowed;
}

/** Run one console write so that a console that throws (a value's own inspector can) stays inside. */
function quietly(write: () => void): void {
  try {
    write();
  } catch {
    // Nothing is left to report to.
  }
}

/** One line on standard error when a report could not be handed over; never throws. */
function reportFailure(method: string, failure: unknown): void {
  quietly(() => console.error(`edition host: ${method} could not be delivered`, failure));
}

/** Run one tracker call under the "never throws, never waits" rule. */
function send(method: string, call: () => unknown): void {
  try {
    // A tracker may answer with a promise: adopt it so its rejection is
    // reported here instead of surfacing as an unhandled one.
    Promise.resolve(call()).catch((failure: unknown) => reportFailure(method, failure));
  } catch (failure) {
    reportFailure(method, failure);
  }
}

/**
 * Where reports go when the host connected nothing: standard error, and only
 * standard error — on the stdio transport standard output is the protocol
 * wire. The console methods are looked up per call, never captured.
 */
const STANDARD_ERROR_TRACKER: HostTracker = {
  captureException(error, context) {
    if (context === undefined) console.error(error);
    else console.error(error, context);
  },
  captureMessage(message, context) {
    const write = context?.level === "error" ? console.error : console.warn;
    if (context === undefined) write(message);
    else write(message, context);
  },
};

/**
 * Build the host services.
 *
 * A report reaches the `tracker` once, with the same error or message and a
 * copy of the context narrowed to `tags`, `contexts` and `level`
 * (`undefined` when no context was given). A tracker that throws, or answers
 * with a promise that rejects, costs one `console.error` line and nothing else.
 *
 * Without a `tracker`, reports go to standard error only: `console.error` for
 * an exception and for a message at level `"error"`, `console.warn` for any
 * other message.
 *
 * `logger.warn` and `logger.error` hand their arguments to `console.warn` and
 * `console.error` either way, and a console that throws is swallowed.
 */
export function createHostServices(tracker: HostTracker = STANDARD_ERROR_TRACKER): HostServices {
  return {
    captureException(error, context) {
      send("captureException", () => tracker.captureException(error, narrowContext(context)));
    },
    captureMessage(message, context) {
      send("captureMessage", () => tracker.captureMessage(message, narrowContext(context)));
    },
    logger: {
      warn(message, ...details) {
        quietly(() => console.warn(message, ...details));
      },
      error(message, ...details) {
        quietly(() => console.error(message, ...details));
      },
    },
  };
}
