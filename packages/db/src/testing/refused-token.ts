import { sql } from "drizzle-orm";
import { escapeIdentifier, escapeLiteral } from "pg";
import type { AnyDb } from "../transaction";

/** The temporary constraint's name — what a failure under it reports. */
export const REFUSED_TOKEN_CONSTRAINT = "refuse_fake_token";

/**
 * Run `run` while `table` refuses any row whose access token is `token`: the
 * way a test makes a statement that writes a connection row fail, with the
 * token in the statement's arguments and in the server's `detail`. NOT VALID
 * leaves a row that already holds the token alone until a statement rewrites
 * it. The constraint is dropped again whatever `run` does.
 */
export async function whileAccessTokenRefused<T>(
  db: AnyDb,
  table: "organization_source_connections" | "person_calendar_connections",
  token: string,
  run: () => Promise<T>,
): Promise<T> {
  const name = escapeIdentifier(REFUSED_TOKEN_CONSTRAINT);
  await db.execute(
    sql.raw(
      `ALTER TABLE ${escapeIdentifier(table)} ADD CONSTRAINT ${name} CHECK (access_token <> ${escapeLiteral(token)}) NOT VALID`,
    ),
  );
  try {
    return await run();
  } finally {
    await db.execute(sql.raw(`ALTER TABLE ${escapeIdentifier(table)} DROP CONSTRAINT ${name}`));
  }
}
