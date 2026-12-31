import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { staffAuthTwoFactors } from "./schema";

/**
 * No index may exist on `staff_auth_two_factors.secret`. A btree
 * index would duplicate TOTP secret material into index pages; better-auth
 * declares the index in its plugin schema metadata but never queries by
 * `secret`, so only the `user_id` lookup index (the path better-auth actually
 * uses) may exist. DB-free — runs under `pnpm test`, the PR gate.
 */
describe("staffAuthTwoFactors indexes", () => {
  const indexes = getTableConfig(staffAuthTwoFactors).indexes.map((index) => ({
    name: index.config.name,
    columns: index.config.columns.map((column) =>
      "name" in column ? column.name : String(column),
    ),
  }));

  it("keeps only the user_id lookup index", () => {
    expect(indexes).toEqual([
      {
        name: "staff_auth_two_factors_user_id_idx",
        columns: ["user_id"],
      },
    ]);
  });
});
