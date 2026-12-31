import { DrizzleQueryError } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { ConnectionWriteError, connectionRowWrite } from "./connection-grant";
import { everyStringOf } from "./testing/error-text";

const FAKE_TOKEN_NOT_A_CREDENTIAL = "FAKE-TEST-TOKEN.not-a-real-credential";
const TABLE = "organization_source_connections";
const STATEMENT =
  'update "organization_source_connections" set "access_token" = $1 where "id" = $2';

async function thrownBy(failure: unknown): Promise<ConnectionWriteError> {
  const thrown = await connectionRowWrite(TABLE, () => Promise.reject(failure)).catch(
    (error: unknown) => error,
  );
  if (!(thrown instanceof ConnectionWriteError)) throw new Error("not a ConnectionWriteError");
  return thrown;
}

function leaks(error: unknown): string[] {
  return everyStringOf(error).filter((text) => text.includes(FAKE_TOKEN_NOT_A_CREDENTIAL));
}

/** What the server sends for a refused row: the values sit in `detail` and in the arguments. */
function serverRefusal(fields: Record<string, unknown>): DrizzleQueryError {
  const cause = Object.assign(new Error("new row violates check constraint"), {
    detail: `Failing row contains (${FAKE_TOKEN_NOT_A_CREDENTIAL}).`,
    ...fields,
  });
  return new DrizzleQueryError(STATEMENT, [FAKE_TOKEN_NOT_A_CREDENTIAL, "row-id"], cause);
}

describe("connectionRowWrite", () => {
  it("answers with what the write answered", async () => {
    const row = { id: "row-id" };
    expect(await connectionRowWrite(TABLE, () => Promise.resolve([row]))).toEqual([row]);
  });

  it("names the table, the SQLSTATE, the constraint and the statement, and holds nothing else of the failure", async () => {
    const failure = serverRefusal({ code: "23514", constraint: "refuse_fake_token" });
    expect(leaks(failure)).not.toEqual([]);

    const thrown = await thrownBy(failure);
    expect(leaks(thrown)).toEqual([]);
    expect(thrown.message).toBe(
      `write to ${TABLE} failed, code 23514, constraint refuse_fake_token, statement: ${STATEMENT}`,
    );
    expect(Object.keys(thrown).sort()).toEqual([
      "code",
      "constraint",
      "name",
      "statement",
      "table",
    ]);
    expect(thrown.cause).toBeUndefined();
  });

  it("names the kind of a failure the server never answered, never its message", async () => {
    class ConnectionLost extends Error {}
    const plain = await thrownBy(
      new ConnectionLost(`socket closed on ${FAKE_TOKEN_NOT_A_CREDENTIAL}`),
    );
    expect(leaks(plain)).toEqual([]);
    expect(plain.message).toBe(`write to ${TABLE} failed, code ConnectionLost`);

    const coded = await thrownBy(
      Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    );
    expect(coded.code).toBe("Error ECONNRESET");

    expect((await thrownBy(FAKE_TOKEN_NOT_A_CREDENTIAL)).message).toBe(`write to ${TABLE} failed`);
  });

  it("writes a code or a constraint only when it is one word", async () => {
    const thrown = await thrownBy(
      serverRefusal({
        code: `23514 ${FAKE_TOKEN_NOT_A_CREDENTIAL}`,
        constraint: FAKE_TOKEN_NOT_A_CREDENTIAL,
      }),
    );
    expect(leaks(thrown)).toEqual([]);
    expect(thrown.code).toBe("Error");
    expect(thrown.constraint).toBeNull();
    expect(thrown.statement).toBe(STATEMENT);
  });

  it("reads the constraint from the end of a class-23 message when the server sent no field, and from nowhere else", async () => {
    const named = (code: string, message: string) =>
      thrownBy(new DrizzleQueryError(STATEMENT, [], Object.assign(new Error(message), { code })));
    const violation = 'new row for relation "t" violates check constraint "refuse_fake_token"';
    expect((await named("23514", violation)).constraint).toBe("refuse_fake_token");
    expect((await named("22P02", violation)).constraint).toBeNull();
    expect((await named("23514", `${violation} and more`)).constraint).toBeNull();
    const quoted = await named("23514", `violates constraint "${FAKE_TOKEN_NOT_A_CREDENTIAL}"`);
    expect(quoted.constraint).toBeNull();
    expect(leaks(quoted)).toEqual([]);
  });
});
