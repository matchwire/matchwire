import {
  type AnyDb,
  type OccupationMergeCandidate,
  OccupationRepointContendedError,
  OccupationRepointRefusedError,
} from "@matchwire/db";
import { EMBEDDING_MODEL } from "@matchwire/rag";
import { describe, expect, it, vi } from "vitest";
import {
  type OccupationMergeDeps,
  type OccupationMergeResult,
  occupationMergeLogFragment,
  runOccupationMerge,
} from "./occupation-merge";

const fakeDb = {} as AnyDb;
const SENTINEL = "SENTINEL-2293";
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const A = uuid(1);
const B = uuid(2);
const C = uuid(3);
const D = uuid(4);
const pair = (from: string, into: string, similarity = 0.99): OccupationMergeCandidate => ({
  from,
  into,
  similarity,
});

interface Fakes {
  deps: OccupationMergeDeps;
  candidates: ReturnType<typeof vi.fn>;
  merge: ReturnType<typeof vi.fn>;
}

type Outcome = { recorded: boolean } | { throws: "contended" | "refused" | "other" };

function fakes(
  pairs: OccupationMergeCandidate[],
  outcomes: Record<string, Outcome> = {},
  over: Partial<OccupationMergeDeps> = {},
): Fakes {
  const candidates = vi.fn(async (_db: AnyDb, _input: { model: string }) => pairs);
  const merge = vi.fn(async (_db: AnyDb, input: { from: string; into: string }) => {
    const outcome = outcomes[input.from] ?? { recorded: true };
    if ("throws" in outcome) {
      if (outcome.throws === "contended") throw new OccupationRepointContendedError(input);
      if (outcome.throws === "refused")
        throw new OccupationRepointRefusedError("into_missing", input);
      throw new Error(`the database said ${SENTINEL}`);
    }
    return { persons: 1, jobs: 0, deletedFrom: outcome.recorded, recorded: outcome.recorded };
  });
  return {
    deps: {
      candidates: candidates as never,
      merge: merge as never,
      model: "fake-embedder",
      ...over,
    },
    candidates,
    merge,
  };
}

const calledFroms = (f: Fakes) =>
  f.merge.mock.calls.map((call) => (call[1] as { from: string }).from);

describe("runOccupationMerge", () => {
  it("reads once with the run's embedder — the running one by default — and folds every pair with the same embedder and the read's similarity", async () => {
    const f = fakes([pair(B, A, 0.981)]);
    const result = await runOccupationMerge(fakeDb, f.deps);
    expect(result).toEqual({ compared: 1, merged: 1, deferred: 0, skipped: 0, refused: 0 });
    expect(f.candidates).toHaveBeenCalledTimes(1);
    expect(f.candidates.mock.calls[0]?.[1]).toEqual({ model: "fake-embedder" });
    expect(f.merge).toHaveBeenCalledTimes(1);
    expect(f.merge.mock.calls[0]?.[1]).toEqual({
      from: B,
      into: A,
      similarity: 0.981,
      model: "fake-embedder",
    });

    const defaulted = fakes([], {}, { model: undefined });
    await runOccupationMerge(fakeDb, defaulted.deps);
    expect(defaulted.candidates.mock.calls[0]?.[1]).toEqual({ model: EMBEDDING_MODEL });
  });

  it("AC13 — a contended pair is skipped and the walk goes on; a refused pair is counted refused and the walk goes on; any other error propagates", async () => {
    const contended = fakes([pair(D, A), pair(C, B), pair(uuid(6), uuid(5))], {
      [C]: { throws: "contended" },
    });
    expect(await runOccupationMerge(fakeDb, contended.deps)).toEqual({
      compared: 3,
      merged: 2,
      deferred: 0,
      skipped: 1,
      refused: 0,
    });
    expect(calledFroms(contended)).toEqual([D, C, uuid(6)]);

    const refused = fakes([pair(D, A), pair(C, B), pair(uuid(6), uuid(5))], {
      [C]: { throws: "refused" },
    });
    expect(await runOccupationMerge(fakeDb, refused.deps)).toEqual({
      compared: 3,
      merged: 2,
      deferred: 0,
      skipped: 0,
      refused: 1,
    });
    expect(calledFroms(refused)).toEqual([D, C, uuid(6)]);

    const broken = fakes([pair(D, A), pair(C, B), pair(uuid(6), uuid(5))], {
      [C]: { throws: "other" },
    });
    await expect(runOccupationMerge(fakeDb, broken.deps)).rejects.toThrow(
      `the database said ${SENTINEL}`,
    );
    expect(calledFroms(broken)).toEqual([D, C]);
  });

  it("AC4 / AC13 — one fold per row per night: a row that received a fold does not fold tonight, a row spent by a contended pair stays spent, and two new rows onto one old row both fold", async () => {
    // The chain A<B<C read newest first: C→B folds, B→A waits (B received tonight).
    const chain = fakes([pair(C, B), pair(B, A)]);
    expect(await runOccupationMerge(fakeDb, chain.deps)).toEqual({
      compared: 2,
      merged: 1,
      deferred: 1,
      skipped: 0,
      refused: 0,
    });
    expect(calledFroms(chain)).toEqual([C]);

    // A pair the repoint yielded on still spends its rows: C→B contended, B→A waits.
    const spent = fakes([pair(C, B), pair(B, A)], { [C]: { throws: "contended" } });
    expect(await runOccupationMerge(fakeDb, spent.deps)).toEqual({
      compared: 2,
      merged: 0,
      deferred: 1,
      skipped: 1,
      refused: 0,
    });

    // Three people added the same word: two new rows onto the same old row is not a chain.
    const fan = fakes([pair(C, A), pair(B, A)]);
    expect(await runOccupationMerge(fakeDb, fan.deps)).toEqual({
      compared: 2,
      merged: 2,
      deferred: 0,
      skipped: 0,
      refused: 0,
    });
    expect(calledFroms(fan)).toEqual([C, B]);
  });

  it("a fold that found nothing ({ recorded: false } — the row left between the read and the fold) is counted in neither merged nor skipped", async () => {
    const f = fakes([pair(C, A), pair(B, A)], { [C]: { recorded: false } });
    expect(await runOccupationMerge(fakeDb, f.deps)).toEqual({
      compared: 2,
      merged: 1,
      deferred: 0,
      skipped: 0,
      refused: 0,
    });
  });

  it("an empty read makes no fold call and an all-zero result", async () => {
    const f = fakes([]);
    expect(await runOccupationMerge(fakeDb, f.deps)).toEqual({
      compared: 0,
      merged: 0,
      deferred: 0,
      skipped: 0,
      refused: 0,
    });
    expect(f.merge).not.toHaveBeenCalled();
  });

  it("AC11 — the result and the log fragment carry counts only: no row id, no name", async () => {
    const f = fakes([pair(C, B), pair(B, A), pair(D, A)], {
      [B]: { throws: "contended" },
    });
    const result = await runOccupationMerge(fakeDb, f.deps);
    for (const text of [JSON.stringify(result), occupationMergeLogFragment(result)]) {
      expect(text).not.toContain(SENTINEL);
      expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/);
    }
    const expected: OccupationMergeResult = {
      compared: 3,
      merged: 2,
      deferred: 1,
      skipped: 0,
      refused: 0,
    };
    expect(result).toEqual(expected);
    expect(occupationMergeLogFragment(result)).toBe(
      "merge=compared:3,merged:2,deferred:1,skipped:0,refused:0",
    );
  });
});
