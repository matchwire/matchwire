import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { waitForCoreMigrations } from "../schema-readiness";
import { runMigrations } from "../scripts/migrate";
import { createTestDb, type TestDb } from "./harness";

export const journal = join(dirname(fileURLToPath(import.meta.url)), "../../drizzle");

// Receipts only. The standard sequence comes from v71.2.2. The second uses
// the first successful release for each timestamp, including two backfills
// that later releases no longer carried.
const history = JSON.parse(
  readFileSync(new URL("./legacy-receipts.json", import.meta.url), "utf8"),
) as Record<"standard" | "mixed", Record<string, string>>;
export const standard = Object.entries(history.standard);
export const mixed = Object.entries({ ...history.standard, ...history.mixed }).sort(
  ([a], [b]) => Number(a) - Number(b),
);

export async function record(t: TestDb, receipts: string[][]) {
  // Keep later entries and their serial IDs intact. Use negative fixture IDs
  // so ORDER BY id reads the replacement prefix before every real migration.
  await t.pool.query("DELETE FROM drizzle.__drizzle_migrations WHERE created_at <= $1", [
    standard.at(-1)?.[0],
  ]);
  await t.pool.query(
    `INSERT INTO drizzle.__drizzle_migrations(id,created_at,hash)
    SELECT n - jsonb_array_length($1::jsonb) - 1, (pair->>0)::bigint, pair->>1 FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS x(pair,n) ORDER BY n`,
    [JSON.stringify(receipts)],
  );
}

export async function repeatUpgrade(t: TestDb) {
  expect(await runMigrations(t.url, journal)).toBe(0);
  await waitForCoreMigrations(t.db, { timeoutMs: 0 });
}

export async function refuseUpgrade(t: TestDb, reason: RegExp) {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await runMigrations(t.url, journal)).toBe(1);
    expect(errors).toHaveBeenCalledWith(expect.stringMatching(reason));
    await expect(waitForCoreMigrations(t.db, { timeoutMs: 0 })).rejects.toThrow(reason);
  } finally {
    errors.mockRestore();
  }
}

// ParadeDB can omit the diagnostic field. Only then read the quoted name
// from a complete PostgreSQL error message. The SQLSTATE must always match.
export async function expectViolation(
  statement: Promise<unknown>,
  expected: { constraint: string } | { column: string },
) {
  const error = await statement.then(
    () => null,
    (reason: unknown) => reason,
  );
  if (!(error instanceof Error)) throw new Error("Expected a PostgreSQL error", { cause: error });

  if ("constraint" in expected) {
    expect(error).toMatchObject({ code: "23514" });
    const name = "constraint" in error ? error.constraint : undefined;
    const message = /^new row for relation "[^"]+" violates check constraint "([^"]+)"$/;
    expect(name === undefined ? message.exec(error.message)?.[1] : name).toBe(expected.constraint);
  } else {
    expect(error).toMatchObject({ code: "23502" });
    const name = "column" in error ? error.column : undefined;
    const message =
      /^null value in column "([^"]+)" of relation "[^"]+" violates not-null constraint$/;
    expect(name === undefined ? message.exec(error.message)?.[1] : name).toBe(expected.column);
  }
}

// The last release with the old journal owns conversions. Prove that its
// result survives, and that skipping the conversion while retaining the
// final timestamp cannot silently pass the command or the worker.
export function verifyUpgrade(
  title: string,
  index: number,
  setup: string,
  tables: string[],
  verify?: (t: TestDb) => Promise<void>,
) {
  it(title, async () => {
    const t = await createTestDb();
    onTestFinished(() => t.drop());
    await t.pool.query(`INSERT INTO organizations(name) VALUES('Company');
      INSERT INTO persons(name,resume) VALUES('Person','{}');
      INSERT INTO jobs(organization_id,title,posting) SELECT id,'Job','{}' FROM organizations;
      ${setup}`);
    await verify?.(t);
    const snapshot = async () =>
      Promise.all(
        tables.map(async (table) => {
          const { rows } = await t.pool.query(
            `SELECT to_jsonb(r)::text AS value FROM "${table}" r ORDER BY value`,
          );
          expect(rows.length, table).toBeGreaterThan(0);
          return rows;
        }),
      );
    const before = await snapshot();
    const ledger = async () =>
      (await t.pool.query("SELECT * FROM drizzle.__drizzle_migrations ORDER BY id")).rows;
    expect(standard[index]).toBeDefined();
    await record(
      t,
      standard.filter((_, i) => i !== index),
    );
    const incomplete = await ledger();
    await refuseUpgrade(t, /Unknown or incomplete migration history/);
    expect(await ledger()).toEqual(incomplete);
    expect(await snapshot()).toEqual(before);
    await record(t, standard);
    const completed = await ledger();
    await repeatUpgrade(t);
    expect(await ledger()).toEqual(completed);
    expect(await snapshot()).toEqual(before);
  });
}

export function profileUpgrade(index: number, title: string, earlier: object, current: object) {
  verifyUpgrade(
    title,
    index,
    `
    INSERT INTO profile_versions(person_id,version,resume)
    SELECT id,1,'${JSON.stringify(earlier).replaceAll("'", "''")}' FROM persons;
    UPDATE persons SET resume='${JSON.stringify(current).replaceAll("'", "''")}';`,
    ["persons", "profile_versions"],
  );
}
