import { errorLogLines, errorLogMessage } from "@matchwire/db";

/**
 * How the web server writes an exception to stderr: folded by the one rule
 * every server process shares (`errorLogLines` in `@matchwire/db`) — the name
 * and message, the stack frames and the `cause` chain, a database error as its
 * statement and never its parameters — and written as one record.
 */
export { errorLogLines, errorLogMessage };

/** Write the exception to stderr as one record. */
export function logServerError(error: unknown): void {
  console.error(errorLogLines(error).join("\n"));
}
