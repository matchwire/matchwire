import { DrizzleQueryError } from "drizzle-orm";

/**
 * How a server process writes an exception to stderr.
 *
 * Node's own rendering of an error (`console.error(error)`, `util.inspect`)
 * prints every own property the error carries, and the database library's
 * query error carries the statement's PARAMETERS — a password-reset token when
 * the failing statement looked that token up. The hosting platform keeps
 * stderr for days, so an exception is folded to the lines a reader needs and
 * nothing a request supplied: the name and message, the stack frames, and the
 * `cause` chain under the same rule. The query error is written as the
 * statement — `$1`-shaped, holding no value — and never its parameters.
 *
 * Only the shape of the record is decided here. A message that itself quotes
 * a value is the thrower's to fix, as for the events the monitoring service
 * receives (ADR-0020).
 */

/** How many `cause` links are followed before the chain is cut. */
const MAX_CAUSE_DEPTH = 8;

function isQueryError(error: Error): error is DrizzleQueryError {
  // The class sets no `name`, so the instance is the anchor; the constructor's
  // name covers a second copy of the library in the module graph.
  return error instanceof DrizzleQueryError || error.constructor.name === "DrizzleQueryError";
}

/**
 * The frames of `error.stack` — the part AFTER the message, so a message that
 * itself contains a line starting with `at ` is never mistaken for a frame.
 */
function stackFrames(error: Error): string[] {
  const stack = error.stack ?? "";
  const messageEnd = error.message === "" ? -1 : stack.indexOf(error.message);
  const frames = messageEnd === -1 ? stack : stack.slice(messageEnd + error.message.length);
  return frames.split("\n").filter((line) => line.trimStart().startsWith("at "));
}

/**
 * What one error says, for a log line that writes a message and no stack: a
 * query error's is the statement, never its parameters.
 */
export function errorLogMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (isQueryError(error)) return `Failed query: ${error.query}`;
  return error.message;
}

/**
 * The same rule applied to the error itself, for a record written by code
 * that is not ours: a query error's `message` becomes its statement
 * ({@link errorLogMessage}) and its `stack` that headline over the original
 * frames, so neither holds a parameter. The error is changed in place and
 * returned: its class, `cause` and other properties stay, so a reader that
 * groups by type or walks the chain sees what it saw before. Any other value
 * is returned untouched. Call it where the error leaves our code, never
 * before a branch that reads the error.
 */
export function foldQueryError<T>(error: T): T {
  if (!(error instanceof Error) || !isQueryError(error)) return error;
  // The frames are read while the message is still the one the stack starts with.
  const frames = stackFrames(error);
  const message = errorLogMessage(error);
  error.message = message;
  error.stack = [`${error.name}: ${message}`, ...frames].join("\n");
  return error;
}

function headline(error: Error): string {
  if (isQueryError(error)) return `DrizzleQueryError: ${errorLogMessage(error)}`;
  return `${error.name}: ${error.message}`;
}

function lines(value: unknown, depth: number, seen: Set<unknown>): string[] {
  if (!(value instanceof Error)) return [String(value)];
  if (seen.has(value)) return [`${value.name}: (already written above)`];
  seen.add(value);
  const out = [headline(value), ...stackFrames(value)];
  if (value instanceof AggregateError) {
    for (const member of value.errors) out.push(...nested("error", member, depth, seen));
  }
  if (value.cause !== undefined) {
    out.push(...nested("caused by", value.cause, depth, seen));
  }
  return out;
}

/** One linked error — a `cause` or an `AggregateError` member — indented under its label. */
function nested(label: string, value: unknown, depth: number, seen: Set<unknown>): string[] {
  if (depth >= MAX_CAUSE_DEPTH) return [`  ${label}: (chain cut)`];
  const [first, ...rest] = lines(value, depth + 1, seen);
  return [`  ${label}: ${first}`, ...rest.map((line) => `  ${line}`)];
}

/**
 * The lines written for an exception: `<name>: <message>`, its `at ` frames,
 * then the `cause` chain indented under `caused by:` and an `AggregateError`'s
 * members under `error:`, each by the same rule. A query error's
 * headline is the statement; its parameters are written nowhere. A value that
 * is not an `Error` is one line, its `String()`.
 */
export function errorLogLines(error: unknown): string[] {
  return lines(error, 0, new Set());
}
