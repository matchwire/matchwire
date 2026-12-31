import { describe, expect, it } from "vitest";
import { deployedCommit } from "./deployed-commit";

const A = "0123456789abcdef0123456789abcdef01234567";
const B = "fedcba9876543210fedcba9876543210fedcba98";
// [MW_DEPLOYED_COMMIT, RAILWAY_GIT_COMMIT_SHA, answer] — one table for the three hosts.
const CASES: [string | undefined, string | undefined, string | null][] = [
  [undefined, undefined, null],
  [A, undefined, A],
  [undefined, B, B],
  [A, B, A],
  [A.toUpperCase(), undefined, null],
  [A.slice(0, 12), undefined, null],
  ["", undefined, null],
  [`${A}\n`, undefined, null],
  [` ${A}`, undefined, null],
  [`${A} `, undefined, null],
  [`${A}0`, undefined, null],
  [undefined, B.toUpperCase(), null],
  [undefined, B.slice(0, 7), null],
  [undefined, "", null],
  // A malformed or empty first variable never falls through to the second.
  ["not-a-commit", B, null],
  ["", B, null],
];

describe("deployed commit", () => {
  it.each(CASES)("%j / %j => %j", (own, railway, expected) => {
    expect(deployedCommit({ MW_DEPLOYED_COMMIT: own, RAILWAY_GIT_COMMIT_SHA: railway })).toBe(
      expected,
    );
  });
});
