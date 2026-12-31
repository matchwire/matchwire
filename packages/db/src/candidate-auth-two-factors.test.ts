import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { candidateAuthTwoFactors } from "./schema";

/**
 * No index may exist on `candidate_auth_two_factors.secret` — the staff
 * twin's rule (see staff-auth-two-factors.test.ts): better-auth declares the
 * index in its plugin schema metadata but never queries by `secret`, and a
 * btree index would duplicate TOTP secret material into index pages. Only
 * the `user_id` lookup index may exist. DB-free — runs under `pnpm test`.
 */
describe("candidateAuthTwoFactors indexes", () => {
  const indexes = getTableConfig(candidateAuthTwoFactors).indexes.map((index) => ({
    name: index.config.name,
    columns: index.config.columns.map((column) =>
      "name" in column ? column.name : String(column),
    ),
  }));

  // The whole-list equality is also the secret-column rule: any index on `secret` adds an entry.
  it("keeps only the user_id lookup index", () => {
    expect(indexes).toEqual([
      {
        name: "candidate_auth_two_factors_user_id_idx",
        columns: ["user_id"],
      },
    ]);
  });
});
