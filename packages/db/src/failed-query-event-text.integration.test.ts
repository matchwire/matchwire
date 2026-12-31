import { inspect } from "node:util";
import { scrubSentryEvent } from "@matchwire/observability/scrub";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "./testing/harness";

/**
 * Real-database coverage (ADR-0056) for what the event scrubber makes of a
 * failed statement. The rule reads two wordings it does not own — the ORM's
 * text for a failed statement and the server's messages — so both are pinned
 * here as the real client and the real server spell them today: when either
 * changes, this file goes red before the rule passes over nothing.
 */

/** An argument no shape rule reads: plain words with spaces between them. */
const MARK = "probe arg mark";

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
  await t.db.execute(
    sql`create table probe_rows (id integer primary key, label text not null, code text constraint probe_rows_code_key unique)`,
  );
  await t.db.execute(sql`insert into probe_rows (id, label, code) values (1, 'kept', ${MARK})`);
});

afterAll(async () => {
  await t.drop();
});

async function failureOf(statement: Promise<unknown>): Promise<Error> {
  const outcome = await statement.then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!(outcome instanceof Error)) throw new Error("the statement did not fail");
  return outcome;
}

/** An error and its causes, innermost first — the order an SDK lists a chain in. */
function chainOf(error: Error): Error[] {
  return error.cause instanceof Error ? [...chainOf(error.cause), error] : [error];
}

/**
 * The event an SDK builds when the application captures `error` and logs it:
 * the chain as exception values, and the log line as a breadcrumb that holds
 * the text Node prints for the error in its message and the error's own
 * message and stack in its data. A second breadcrumb is the line of a logger
 * that wraps the error in an object, which Node prints indented.
 */
function eventOf(error: Error) {
  return {
    exception: {
      values: chainOf(error).map(({ name, message }) => ({ type: name, value: message })),
    },
    breadcrumbs: [
      {
        category: "console",
        message: inspect(error),
        data: { arguments: [{ message: error.message, stack: error.stack }], logger: "console" },
      },
      {
        category: "console",
        message: inspect({ error }),
        data: { arguments: [], logger: "console" },
      },
    ],
  };
}

describe("a failed statement's text on an event", () => {
  it.each([
    {
      name: "a value the server cannot convert",
      run: () => t.db.execute(sql`select ${MARK}::uuid`),
      statement: "select $1::uuid",
      params: MARK,
      server: `invalid input syntax for type uuid: "${MARK}"`,
      detail: undefined,
      kept: "invalid input syntax for type uuid: [REDACTED]",
    },
    {
      name: "a unique constraint",
      run: () =>
        t.db.execute(
          sql`insert into probe_rows (id, label, code) values (${2}, ${"kept"}, ${MARK})`,
        ),
      statement: "insert into probe_rows (id, label, code) values ($1, $2, $3)",
      params: `2,kept,${MARK}`,
      server: 'duplicate key value violates unique constraint "probe_rows_code_key"',
      detail: `Key (code)=(${MARK}) already exists.`,
      kept: 'duplicate key value violates unique constraint "probe_rows_code_key"',
    },
    {
      name: "a not-null constraint",
      run: () =>
        t.db.execute(sql`insert into probe_rows (id, label, code) values (${3}, ${null}, ${MARK})`),
      statement: "insert into probe_rows (id, label, code) values ($1, $2, $3)",
      params: `3,,${MARK}`,
      server: 'null value in column "label" of relation "probe_rows" violates not-null constraint',
      detail: `Failing row contains (3, null, ${MARK}).`,
      kept: 'null value in column "label" of relation "probe_rows" violates not-null constraint',
    },
  ])("keeps the statement and the names, and no argument: $name", async (row) => {
    const error = await failureOf(row.run());
    const event = eventOf(error);

    // Today's wording, as the rule reads it — and the argument is in all of it.
    expect(event.exception.values.map(({ value }) => value)).toEqual([
      row.server,
      `Failed query: ${row.statement}\nparams: ${row.params}`,
    ]);
    const [crumb, nested] = event.breadcrumbs;
    expect(nested?.message).toContain(`Failed query: ${row.statement}\n  params: ${row.params}\n`);
    expect(crumb?.message).toContain(`Failed query: ${row.statement}\nparams: ${row.params}\n`);
    // Behind the argument list Node prints the error's properties, the
    // arguments among them, and its cause.
    expect(crumb?.message.split(MARK).length).toBeGreaterThanOrEqual(3);
    expect(crumb?.message).toContain(row.server);
    if (row.detail !== undefined) expect(crumb?.message).toContain(`detail: '${row.detail}'`);
    expect(crumb?.data.arguments[0]?.stack).toContain(`params: ${row.params}\n`);

    const scrubbed = scrubSentryEvent(event);

    const cut = `Failed query: ${row.statement}\nparams: [REDACTED]`;
    expect(JSON.stringify(scrubbed)).not.toContain(MARK);
    expect(scrubbed.exception.values.map(({ value }) => value)).toEqual([row.kept, cut]);
    expect(scrubbed.breadcrumbs[0]?.message.endsWith(cut)).toBe(true);
    expect(scrubbed.breadcrumbs[0]?.data.arguments[0]?.message).toBe(cut);
    expect(scrubbed.breadcrumbs[0]?.data.arguments[0]?.stack?.endsWith(cut)).toBe(true);
    expect(scrubbed.breadcrumbs[1]?.message.endsWith(cut.replace("\nparams", "\n  params"))).toBe(
      true,
    );
    expect(scrubSentryEvent(scrubbed)).toEqual(scrubbed);
  });
});
