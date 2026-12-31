import { describe, expect, it } from "vitest";
import { completeOrgSignup } from "./org-signup";
import type { Transaction } from "./transaction";

describe("completeOrgSignup — the issuance's after-commit announcement", () => {
  it("refuses an open transaction by type, so the announcement can never ride a caller's transaction (AC5)", () => {
    // A compile-time pin, read by the lane's typecheck: a drizzle transaction
    // is structurally an AnyDb, so the refusal is OuterDb's `rollback?: never`.
    // The function is never called; the `expect` keeps the body a test.
    const refused = async (tx: Transaction) => {
      // @ts-expect-error — a Transaction is not an OuterDb
      await completeOrgSignup(tx, { token: "t", passwordHash: "h" });
    };
    expect(refused).toBeTypeOf("function");
  });
});
