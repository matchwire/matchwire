import { inspect } from "node:util";
import { DrizzleQueryError } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { errorLogLines, errorLogMessage, foldQueryError } from "./error-log";

/** A value shaped like a token, nowhere else in this file's expectations. */
const MARK = "probe-token-mark-91c4e2";

/** The database library's query error as the driver raises it under it. */
function queryError(): DrizzleQueryError {
  const pg = new Error('relation "candidate_auth_verifications" does not exist');
  pg.name = "error";
  return new DrizzleQueryError(
    'select "id", "value" from "candidate_auth_verifications" where "identifier" = $1 limit $2',
    [`reset-password:${MARK}`, 1],
    pg,
  );
}

describe("errorLogLines", () => {
  it("writes the query error as its statement, with cause and frames, never its parameters", () => {
    const error = queryError();
    // The control: Node's own rendering does print the parameter.
    expect(inspect(error)).toContain(MARK);
    expect(error.message).toContain(MARK);

    const lines = errorLogLines(error);
    const text = lines.join("\n");
    expect(text).not.toContain(MARK);
    expect(lines[0]).toBe(
      'DrizzleQueryError: Failed query: select "id", "value" from "candidate_auth_verifications" where "identifier" = $1 limit $2',
    );
    expect(lines.some((line) => line.trimStart().startsWith("at "))).toBe(true);
    expect(text).toContain(
      'caused by: error: relation "candidate_auth_verifications" does not exist',
    );
  });

  it("never writes an error's own properties — util.inspect would", () => {
    const error = Object.assign(new Error("lookup failed"), { token: MARK, params: [MARK] });
    expect(inspect(error)).toContain(MARK);
    const text = errorLogLines(error).join("\n");
    expect(text).not.toContain(MARK);
    expect(text).toMatch(/^Error: lookup failed\n/);
  });

  it("writes the whole cause chain, each link indented under caused by:", () => {
    const root = new Error("socket closed");
    const middle = new Error("query failed", { cause: root });
    const top = new TypeError("loader failed", { cause: middle });
    const lines = errorLogLines(top);
    expect(lines[0]).toBe("TypeError: loader failed");
    const causes = lines.filter((line) => line.includes("caused by:"));
    expect(causes).toEqual([
      "  caused by: Error: query failed",
      "    caused by: Error: socket closed",
    ]);
    // Frames of the inner errors are indented with their link.
    expect(lines.some((line) => /^ {4}at /.test(line))).toBe(true);
  });

  it("takes frames only after the message, so a message shaped like a frame is not one", () => {
    const planted = new Error(`lookup failed\n    at ${MARK} (file:1:1)`);
    const lines = errorLogLines(planted);
    expect(lines[0]).toBe(`Error: lookup failed\n    at ${MARK} (file:1:1)`);
    // The planted line is part of the headline (the message is written as is);
    // it is not repeated as a frame, and the real frames follow.
    expect(lines.slice(1).some((line) => line.includes(MARK))).toBe(false);
    expect(lines.slice(1).every((line) => line.trimStart().startsWith("at "))).toBe(true);
    expect(lines.length).toBeGreaterThan(1);
  });

  it("folds an AggregateError's members under error:, by the same rule", () => {
    const aggregate = new AggregateError([queryError(), new Error("second")], "two failed");
    const text = errorLogLines(aggregate).join("\n");
    expect(text).toMatch(/^AggregateError: two failed\n/);
    expect(text).toContain("  error: DrizzleQueryError: Failed query: ");
    expect(text).toContain("  error: Error: second");
    expect(text).not.toContain(MARK);
  });

  it("cuts a cause cycle instead of looping", () => {
    const a = new Error("a");
    const b = new Error("b", { cause: a });
    a.cause = b;
    const lines = errorLogLines(a);
    expect(lines.filter((line) => line.includes("already written above"))).toHaveLength(1);
  });

  it("writes a value that is not an Error as one line", () => {
    expect(errorLogLines("plain text")).toEqual(["plain text"]);
    expect(errorLogLines({ token: MARK })).toEqual(["[object Object]"]);
    expect(errorLogLines(undefined)).toEqual(["undefined"]);
  });
});

describe("errorLogMessage", () => {
  it("is the statement for a query error and the message for any other", () => {
    expect(errorLogMessage(queryError())).not.toContain(MARK);
    expect(errorLogMessage(queryError())).toMatch(/^Failed query: select /);
    expect(errorLogMessage(new Error("lookup failed"))).toBe("lookup failed");
    expect(errorLogMessage("plain text")).toBe("plain text");
  });
});

describe("foldQueryError", () => {
  const STATEMENT =
    'Failed query: select "id", "value" from "candidate_auth_verifications" where "identifier" = $1 limit $2';
  const rows: ReadonlyArray<readonly [string, () => Error, string | undefined]> = [
    ["a query error loses its parameters from message and stack", queryError, STATEMENT],
    ["any other error is left as it was", () => new Error(`lookup failed for ${MARK}`), undefined],
  ];

  it.each(rows)("%s", (_label, make, folded) => {
    const error = make();
    const { message, stack, cause } = error;
    const frames = (stack ?? "").split("\n").filter((line) => line.trimStart().startsWith("at "));
    // Not vacuous: the record held the mark before the fold.
    expect(`${message}\n${stack}`).toContain(MARK);
    expect(frames.length).toBeGreaterThan(0);

    expect(foldQueryError(error)).toBe(error);

    expect(error.cause).toBe(cause);
    if (folded === undefined) {
      expect(error.message).toBe(message);
      expect(error.stack).toBe(stack);
      return;
    }
    expect(error).toBeInstanceOf(DrizzleQueryError);
    expect(error.message).toBe(folded);
    expect(error.stack).toBe([`Error: ${folded}`, ...frames].join("\n"));
    expect(`${error.message}\n${error.stack}`).not.toContain(MARK);
    // A second pass finds nothing more to fold.
    foldQueryError(error);
    expect(error.message).toBe(folded);
  });

  it("returns a value that is not an Error as it is", () => {
    const value = { message: MARK };
    expect(foldQueryError(value)).toBe(value);
    expect(foldQueryError(MARK)).toBe(MARK);
  });
});
