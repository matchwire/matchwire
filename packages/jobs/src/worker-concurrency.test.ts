import { describe, expect, it } from "vitest";
import {
  resolveWorkerConcurrency,
  WORKER_CONCURRENCY_DEFAULT,
  WORKER_CONCURRENCY_ENV,
} from "./worker-concurrency";

describe("resolveWorkerConcurrency", () => {
  it("returns the default 5 when MW_WORKER_CONCURRENCY is unset", () => {
    expect(resolveWorkerConcurrency({})).toBe(5);
    expect(WORKER_CONCURRENCY_DEFAULT).toBe(5);
  });

  it.each([
    ["1", 1],
    ["5", 5],
    ["10", 10],
  ])("returns %s as an integer (bounds included)", (raw, expected) => {
    expect(resolveWorkerConcurrency({ [WORKER_CONCURRENCY_ENV]: raw })).toBe(expected);
  });

  it.each([["abc"], ["2.5"], ["-1"], [" 3"], [""]])(
    "throws on non-integer value %j with the setting name in the message",
    (raw) => {
      expect(() => resolveWorkerConcurrency({ [WORKER_CONCURRENCY_ENV]: raw })).toThrow(
        /MW_WORKER_CONCURRENCY must be an integer between 1 and 10/,
      );
    },
  );

  it.each([["0"], ["11"], ["100"]])("throws on out-of-range value %j", (raw) => {
    expect(() => resolveWorkerConcurrency({ [WORKER_CONCURRENCY_ENV]: raw })).toThrow(
      /MW_WORKER_CONCURRENCY must be an integer between 1 and 10/,
    );
  });
});
