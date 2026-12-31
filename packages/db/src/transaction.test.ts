import { describe, expect, it } from "vitest";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * DB-free coverage for the `withTransaction` contract; the whole
 * integration suite exercises it against a real database through every
 * choke point.
 */

/** A fake db recording how often a transaction was opened. */
function fakeDb(log: string[]): AnyDb {
  return {
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      log.push("begin");
      return await fn({
        transaction: async (inner: (tx: unknown) => Promise<unknown>) => {
          log.push("savepoint");
          return await inner({});
        },
      });
    },
  } as unknown as AnyDb;
}

describe("withTransaction", () => {
  it("returns the callback's result, run inside the transaction", async () => {
    const log: string[] = [];
    const result = await withTransaction(fakeDb(log), async () => "payload");
    expect(result).toBe("payload");
    expect(log).toEqual(["begin"]);
  });

  it("propagates the callback's rejection", async () => {
    const failure = new Error("callback failed");
    await expect(
      withTransaction(fakeDb([]), async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });

  it("accepts a transaction: the nested call opens a savepoint on it", async () => {
    const log: string[] = [];
    const result = await withTransaction(fakeDb(log), async (tx: Transaction) => {
      return await withTransaction(tx, async () => "nested");
    });
    expect(result).toBe("nested");
    expect(log).toEqual(["begin", "savepoint"]);
  });
});
