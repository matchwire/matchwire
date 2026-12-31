import { DrizzleQueryError } from "drizzle-orm";

/**
 * The one authorization a connection row holds, as a writer knew it when it
 * judged: the refresh token when the row has one, the access token when it
 * has none (Notion, a Google row the provider withheld a refresh token
 * from). A reconnect always saves a new authorization, so one of the two
 * changes.
 */
export interface ConnectionGrant {
  accessToken: string;
  refreshToken: string | null;
}

/**
 * What a grant-bound write did. `landed: false` means the row now holds
 * another authorization — nothing was written, and `row` is what it holds.
 */
export interface GrantWrite<Row> {
  landed: boolean;
  row: Row;
}

/**
 * Whether the row still holds the authorization the writer judged. Compared
 * in process, over a row read under its lock — a token is never a statement
 * argument, so a failing statement cannot carry one in its message.
 */
export function holdsGrant(row: ConnectionGrant, judged: ConnectionGrant): boolean {
  if (judged.refreshToken !== null) return row.refreshToken === judged.refreshToken;
  return row.accessToken === judged.accessToken;
}

/**
 * What a failed write to a connection row says. The statements that write
 * these rows take the tokens as arguments, and the server's own `detail`
 * quotes the whole failing row, so the choke throws this in place of the
 * driver's error: it names the table, the SQLSTATE, the constraint and the
 * statement in its `$1` shape, and holds no argument, no server message, no
 * `detail` and no `cause` — whatever a caller, a log line or a queue's
 * `last_error` writes of it, a token is not there to write.
 */
export class ConnectionWriteError extends Error {
  override name = "ConnectionWriteError";
  constructor(
    readonly table: string,
    /**
     * The SQLSTATE; when the server never answered, the kind of error the
     * driver threw and the driver's own code (`Error ECONNRESET`).
     */
    readonly code: string | null,
    readonly constraint: string | null,
    /** The failed statement, placeholders in place of values. */
    readonly statement: string | null,
  ) {
    super(
      [
        `write to ${table} failed`,
        ...(code === null ? [] : [`code ${code}`]),
        ...(constraint === null ? [] : [`constraint ${constraint}`]),
        ...(statement === null ? [] : [`statement: ${statement}`]),
      ].join(", "),
    );
  }
}

/** Five characters, as the server sends it. */
const SQLSTATE_SHAPE = /^[0-9A-Z]{5}$/;
/** A constraint, a driver code or a class name — one word, so never free text quoting a value. */
const WORD_SHAPE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

function word(value: unknown, shape: RegExp = WORD_SHAPE): string | null {
  return typeof value === "string" && shape.test(value) ? value : null;
}

/**
 * The constraint a class-23 failure names. The server's field when it sends
 * one; some builds send none, and then the name is read from the end of the
 * server's message — in that class the message is built from identifiers
 * alone (the values go to `detail`), and only the quoted word is kept.
 */
const CONSTRAINT_AT_MESSAGE_END = / constraint "([^"]+)"$/;

function constraintOf(fields: { code?: unknown; constraint?: unknown; message?: unknown }) {
  if (fields.constraint !== undefined) return word(fields.constraint);
  if (typeof fields.code !== "string" || !fields.code.startsWith("23")) return null;
  if (typeof fields.message !== "string") return null;
  return word(CONSTRAINT_AT_MESSAGE_END.exec(fields.message)?.[1]);
}

function isQueryError(error: unknown): error is DrizzleQueryError {
  return (
    error instanceof DrizzleQueryError ||
    (error instanceof Error && error.constructor.name === "DrizzleQueryError")
  );
}

/**
 * Run one statement that inserts or updates a connection row; a failure
 * leaves as a {@link ConnectionWriteError}. Every such statement of the two
 * connection chokes goes through here.
 */
export async function connectionRowWrite<T>(
  table: string,
  write: () => PromiseLike<T>,
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    const statement = isQueryError(error) ? error.query : null;
    const source: unknown = isQueryError(error) ? error.cause : error;
    const fields = (source instanceof Error ? source : {}) as {
      code?: unknown;
      constraint?: unknown;
      message?: unknown;
    };
    const kind = source instanceof Error ? word(source.constructor.name) : null;
    const driver = [kind, word(fields.code)].filter((part) => part !== null);
    throw new ConnectionWriteError(
      table,
      word(fields.code, SQLSTATE_SHAPE) ?? (driver.length === 0 ? null : driver.join(" ")),
      constraintOf(fields),
      statement,
    );
  }
}
