import type { NormalizeOccupationsInput, OccupationNormalization } from "@matchwire/agent";
import type { AnyDb, OccupationMergeCandidate } from "@matchwire/db";
import { EmbeddingUnavailableError } from "@matchwire/rag";
import { describe, expect, it, vi } from "vitest";
import type { OccupationMergeResult } from "./occupation-merge";
import {
  OCCUPATION_NORMALIZE_TASK,
  type OccupationNormalizeDeps,
  type OccupationNormalizeResult,
  type OccupationNormalizeTaskResult,
  occupationNormalizeFailureMessage,
  occupationNormalizeLogLine,
  runOccupationNormalize,
  runOccupationNormalizeTask,
  shouldFailRun,
} from "./occupation-normalize";
import { WORKER_CRON_MONITORS, WORKER_CRONTAB } from "./runner";
import { taskList } from "./tasks";

const fakeDb = {} as AnyDb;
const SENTINEL = "SENTINEL-7f3a";

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const rows = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ id: uuid(i + 1), text: `${SENTINEL}-word-${i + 1}` }));

/** An answer for every item of the batch, all occupations unless `verdict` says otherwise. */
const answerAll =
  (
    verdict: (id: string) => boolean = () => false,
    lang: OccupationNormalization["items"][number]["lang"] = "ja",
  ) =>
  async (input: NormalizeOccupationsInput): Promise<OccupationNormalization> => ({
    items: input.items.map((item) => ({
      id: item.id,
      lang,
      names: { en: "accountant", ja: "経理", zhHans: "会计", zhHant: "會計" },
      description: verdict(item.id) ? "" : "Keeps the books and closes the month.",
      notAnOccupation: verdict(item.id),
    })),
  });

const NO_MERGE: OccupationMergeResult = {
  compared: 0,
  merged: 0,
  deferred: 0,
  skipped: 0,
  refused: 0,
};

interface Fakes {
  deps: OccupationNormalizeDeps;
  list: ReturnType<typeof vi.fn>;
  mark: ReturnType<typeof vi.fn>;
  reembed: ReturnType<typeof vi.fn>;
  extract: ReturnType<typeof vi.fn>;
  /** The merge stage's fake read; answers `pairs`, records its calls. */
  candidates: ReturnType<typeof vi.fn>;
  merge: ReturnType<typeof vi.fn>;
  lanes: string[];
  marked: Set<string>;
}

function fakes(
  available: ReturnType<typeof rows>,
  extractImpl: (input: NormalizeOccupationsInput) => Promise<OccupationNormalization>,
  over: Partial<OccupationNormalizeDeps> = {},
  pairs: OccupationMergeCandidate[] = [],
): Fakes {
  const marked = new Set<string>();
  const lanes: string[] = [];
  const candidates = vi.fn(async (_db: AnyDb, _input: { model: string }) => pairs);
  const merge = vi.fn(async (_db: AnyDb, _input: { from: string; into: string }) => ({
    persons: 0,
    jobs: 0,
    deletedFrom: true,
    recorded: true,
  }));
  const list = vi.fn(async (_db: AnyDb, { limit }: { limit: number }) =>
    available.filter((row) => !marked.has(row.id)).slice(0, limit),
  );
  const mark = vi.fn(async (_db: AnyDb, input: { id: string }) => {
    if (marked.has(input.id) || !available.some((row) => row.id === input.id)) {
      return { applied: false };
    }
    marked.add(input.id);
    return { applied: true };
  });
  const reembed = vi.fn(async (_db: AnyDb, input: { where: { ids: readonly string[] } }) => ({
    embedded: input.where.ids.length,
  }));
  const extract = vi.fn(extractImpl);
  const spend: OccupationNormalizeDeps["spend"] = async (_db, args, fn) => {
    lanes.push(args.lane);
    return await fn();
  };
  const embed = async (texts: string[]) => texts.map(() => [0]);
  return {
    deps: {
      list: list as never,
      mark: mark as never,
      reembed: reembed as never,
      spend,
      embed,
      model: "fake-embedder",
      normalize: { extract },
      now: () => new Date("2026-09-20T20:00:00Z"),
      merge: { candidates: candidates as never, merge: merge as never },
      ...over,
    },
    list,
    mark,
    reembed,
    extract,
    candidates,
    merge,
    lanes,
    marked,
  };
}

describe("occupation:normalize constants", () => {
  it("names the task", () => {
    expect(OCCUPATION_NORMALIZE_TASK).toBe("occupation:normalize");
  });
});

function isFlakyCall(call: number) {
  return call === 1 || call === 2 || call === 4 || call === 5;
}

describe("runOccupationNormalize", () => {
  it("AC3 — reads at most the run limit and sends the rows in batches of 20: 43 rows → 20/20/3 calls", async () => {
    const f = fakes(rows(43), answerAll(), { runLimit: 43 });
    const result = await runOccupationNormalize(fakeDb, f.deps);
    expect(f.list).toHaveBeenCalledExactlyOnceWith(fakeDb, { limit: 43 });
    expect(f.extract.mock.calls.map(([input]) => input.items.length)).toEqual([20, 20, 3]);
    expect(result).toMatchObject({
      picked: 43,
      attempts: 3,
      normalized: 43,
      failed: 0,
      reembedded: 43,
    });
    expect(f.marked.size).toBe(43);
  });

  it("AC3 — a run limit of 25 over 43 rows makes two calls (20/5) and leaves 18 rows unmarked", async () => {
    const f = fakes(rows(43), answerAll(), { runLimit: 25 });
    const result = await runOccupationNormalize(fakeDb, f.deps);
    expect(f.extract.mock.calls.map(([input]) => input.items.length)).toEqual([20, 5]);
    expect(result).toMatchObject({ picked: 25, attempts: 2, normalized: 25 });
    expect(f.marked.size).toBe(25);
  });

  it("AC3 — the batch size is injectable but bounded by the seam's ceiling", async () => {
    const f = fakes(rows(9), answerAll(), { batchSize: 4 });
    await runOccupationNormalize(fakeDb, f.deps);
    expect(f.extract.mock.calls.map(([input]) => input.items.length)).toEqual([4, 4, 1]);
    await expect(runOccupationNormalize(fakeDb, { ...f.deps, batchSize: 41 })).rejects.toThrow(
      RangeError,
    );
    await expect(runOccupationNormalize(fakeDb, { ...f.deps, batchSize: 0 })).rejects.toThrow(
      RangeError,
    );
  });

  it("AC4 — nothing to pick: no attempt, no call, no re-embed, and the run is ok", async () => {
    const f = fakes([], answerAll());
    const result = await runOccupationNormalize(fakeDb, f.deps);
    expect(result).toEqual({
      picked: 0,
      attempts: 0,
      normalized: 0,
      notAnOccupation: 0,
      failed: 0,
      reembedded: 0,
      unembedded: 0,
      byLang: { ja: 0, en: 0, zhHans: 0, zhHant: 0, other: 0 },
    });
    expect(f.extract).not.toHaveBeenCalled();
    expect(f.reembed).not.toHaveBeenCalled();
    expect(f.lanes).toEqual([]);
    expect(shouldFailRun(result)).toBe(false);
  });

  it("AC5 — items the model did not answer are counted failed and left unmarked; the rest are marked", async () => {
    const all = rows(20);
    const skipped = new Set([all[3]?.id, all[11]?.id, all[19]?.id]);
    const f = fakes(all, async (input) => {
      const answered = await answerAll()(input);
      return { items: answered.items.filter((item) => !skipped.has(item.id)) };
    });
    const result = await runOccupationNormalize(fakeDb, f.deps);
    expect(result).toMatchObject({
      picked: 20,
      attempts: 1,
      normalized: 17,
      failed: 3,
      reembedded: 17,
    });
    for (const id of skipped) expect(f.marked.has(id ?? "")).toBe(false);
    // The next night picks exactly the three up.
    const again = fakes(all, answerAll());
    again.marked.clear();
    for (const id of f.marked) again.marked.add(id);
    const next = await runOccupationNormalize(fakeDb, again.deps);
    expect(next).toMatchObject({ picked: 3, attempts: 1, normalized: 3 });
  });

  it("AC5 — a failed call (seam null) counts the whole batch failed and marks nothing", async () => {
    const f = fakes(rows(25), async (input) => {
      if (input.items.length === 20) throw new Error("provider down");
      return await answerAll()(input);
    });
    const result = await runOccupationNormalize(fakeDb, f.deps);
    expect(result).toMatchObject({
      picked: 25,
      attempts: 2,
      normalized: 5,
      failed: 20,
      reembedded: 5,
    });
    expect(f.marked.size).toBe(5);
    expect(f.lanes).toEqual(["occupation_normalize", "occupation_normalize"]);
  });

  it("AC7 — three consecutive failed batches stop the run: 100 rows, always null → attempts 3, failed 60, the rest uncounted", async () => {
    const f = fakes(rows(100), async () => {
      throw new Error("provider down");
    });
    const result = await runOccupationNormalize(fakeDb, f.deps);
    expect(result).toMatchObject({
      picked: 100,
      attempts: 3,
      normalized: 0,
      notAnOccupation: 0,
      failed: 60,
    });
    expect(f.mark).not.toHaveBeenCalled();
    expect(f.reembed).not.toHaveBeenCalled();
    expect(shouldFailRun(result)).toBe(true);
    await expect(
      runOccupationNormalizeTask(
        fakeDb,
        fakes(rows(100), async () => {
          throw new Error("provider down");
        }).deps,
      ),
    ).rejects.toThrow("occupation:normalize: 0 of 100 rows marked across 3 attempts");
  });

  it("AC7 — a success in between resets the consecutive count", async () => {
    let call = 0;
    const f = fakes(rows(120), async (input) => {
      call += 1;
      if (isFlakyCall(call)) throw new Error("flaky");
      return await answerAll()(input);
    });
    const result = await runOccupationNormalize(fakeDb, f.deps);
    expect(result).toMatchObject({ picked: 120, attempts: 6, normalized: 40, failed: 80 });
  });

  it("AC10 — re-embeds once with exactly the ids that became occupations, never a rejected row, with the injected embedder", async () => {
    const all = rows(6);
    const junk = new Set([all[1]?.id, all[4]?.id]);
    const f = fakes(
      all,
      answerAll((id) => junk.has(id), "en"),
    );
    const result = await runOccupationNormalize(fakeDb, f.deps);
    expect(result).toMatchObject({ normalized: 4, notAnOccupation: 2, reembedded: 4 });
    expect(result.byLang).toEqual({ ja: 0, en: 6, zhHans: 0, zhHant: 0, other: 0 });
    expect(f.reembed).toHaveBeenCalledOnce();
    const [, input] = f.reembed.mock.calls[0] as [
      AnyDb,
      { where: { ids: string[] }; embed: unknown; model: string },
    ];
    expect(input.where.ids.sort()).toEqual(
      all
        .filter((row) => !junk.has(row.id))
        .map((row) => row.id)
        .sort(),
    );
    expect(input.model).toBe("fake-embedder");
    expect(input.embed).toBe(f.deps.embed);
    // The rejected rows were marked with the typed text and no description.
    const junkMark = f.mark.mock.calls.find(
      ([, m]) => (m as { id: string }).id === all[1]?.id,
    )?.[1] as {
      names: { en: string };
      description: string | null;
      notAnOccupation: boolean;
    };
    expect(junkMark).toMatchObject({ description: null, notAnOccupation: true });
    expect(junkMark.names.en).toBe(all[1]?.text);
  });

  it("AC10 — with only rejected rows there is nothing to re-embed and the run is ok", async () => {
    const f = fakes(
      rows(3),
      answerAll(() => true),
    );
    const result = await runOccupationNormalize(fakeDb, f.deps);
    expect(result).toMatchObject({ normalized: 0, notAnOccupation: 3, reembedded: 0 });
    expect(f.reembed).not.toHaveBeenCalled();
    expect(shouldFailRun(result)).toBe(false);
  });

  it("a keyless deployment: the re-embed seam rejects with EmbeddingUnavailableError, the marks stand, the rows are counted unembedded and the run is ok", async () => {
    const f = fakes(
      rows(6),
      answerAll((id) => id === uuid(2) || id === uuid(5)),
      {
        reembed: vi.fn(async () => {
          throw new EmbeddingUnavailableError();
        }) as never,
      },
    );
    const result = await runOccupationNormalize(fakeDb, f.deps);
    expect(result).toMatchObject({
      picked: 6,
      normalized: 4,
      notAnOccupation: 2,
      reembedded: 0,
      unembedded: 4,
    });
    expect(f.marked.size).toBe(6);
    expect(shouldFailRun(result)).toBe(false);
  });

  it("the task body reaches the merge stage on that night and does not throw", async () => {
    const f = fakes(rows(3), answerAll(), {
      reembed: vi.fn(async () => {
        throw new EmbeddingUnavailableError();
      }) as never,
    });
    const task = await runOccupationNormalizeTask(fakeDb, f.deps);
    expect(task).toMatchObject({ normalized: 3, reembedded: 0, unembedded: 3, merge: NO_MERGE });
    expect(f.candidates).toHaveBeenCalledTimes(1);
  });

  it("any other re-embed failure still propagates: a provider outage is the retry's to fix", async () => {
    const f = fakes(rows(3), answerAll(), {
      reembed: vi.fn(async () => {
        throw new Error(`provider said ${SENTINEL}`);
      }) as never,
    });
    await expect(runOccupationNormalize(fakeDb, f.deps)).rejects.toThrow(/provider said/);
    // The marks were written before the re-embed: tomorrow's read skips them.
    expect(f.marked.size).toBe(3);
  });

  it("a keyed deployment never counts unembedded", async () => {
    const f = fakes(rows(3), answerAll());
    const result = await runOccupationNormalize(fakeDb, f.deps);
    expect(result).toMatchObject({ reembedded: 3, unembedded: 0 });
  });

  it("a mark that did not apply (another writer got there first) is neither counted nor re-embedded", async () => {
    const all = rows(4);
    const f = fakes(all, answerAll());
    f.marked.add(all[2]?.id ?? "");
    f.list.mockResolvedValueOnce(all); // the read saw it before the other writer
    const result = await runOccupationNormalize(fakeDb, f.deps);
    expect(result).toMatchObject({ picked: 4, normalized: 3, failed: 0, reembedded: 3 });
  });

  it("AC11 — every batch is one attempt on the occupation_normalize lane, failures included", async () => {
    let call = 0;
    const f = fakes(rows(45), async (input) => {
      call += 1;
      if (call === 2) throw new Error("boom");
      return await answerAll()(input);
    });
    const result = await runOccupationNormalize(fakeDb, f.deps);
    expect(result.attempts).toBe(3);
    expect(f.lanes).toEqual(Array(3).fill("occupation_normalize"));
  });

  it("AC14 — the result, the log line and the failure message carry neither the typed text nor a row id", async () => {
    const all = rows(7);
    const f = fakes(all, async (input) => {
      const answered = await answerAll()(input);
      return { items: answered.items.slice(0, 5) };
    });
    const result = await runOccupationNormalize(fakeDb, f.deps);
    const task: OccupationNormalizeTaskResult = { ...result, merge: NO_MERGE };
    const rendered = [
      JSON.stringify(task),
      occupationNormalizeLogLine(task),
      occupationNormalizeFailureMessage(result),
    ];
    for (const text of rendered) {
      expect(text).not.toContain(SENTINEL);
      expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/);
    }
    expect(occupationNormalizeLogLine(task)).toBe(
      "occupation:normalize picked=7 attempts=1 normalized=5 notAnOccupation=0 failed=2 reembedded=5 " +
        "unembedded=0 lang=ja:5,en:0,zhHans:0,zhHant:0,other:0 " +
        "merge=compared:0,merged:0,deferred:0,skipped:0,refused:0",
    );
  });
});

describe("occupationNormalizeLogLine on a keyless night", () => {
  it("prints reembedded=0 unembedded=N in that order, counts only — no id, no typed text", async () => {
    const f = fakes(rows(4), answerAll(), {
      reembed: vi.fn(async () => {
        throw new EmbeddingUnavailableError();
      }) as never,
    });
    const result = await runOccupationNormalize(fakeDb, f.deps);
    const task: OccupationNormalizeTaskResult = { ...result, merge: NO_MERGE };
    const line = occupationNormalizeLogLine(task);
    expect(line).toBe(
      "occupation:normalize picked=4 attempts=1 normalized=4 notAnOccupation=0 failed=0 reembedded=0 " +
        "unembedded=4 lang=ja:4,en:0,zhHans:0,zhHant:0,other:0 " +
        "merge=compared:0,merged:0,deferred:0,skipped:0,refused:0",
    );
    for (const text of [line, JSON.stringify(task)]) {
      expect(text).not.toContain(SENTINEL);
      expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/);
    }
  });
});

describe("runOccupationNormalizeTask — the two stages", () => {
  it("the merge is a stage of this task, not a row of its own: no crontab row, no monitor, no task identifier names it", () => {
    expect(WORKER_CRONTAB.split("\n").filter((line) => /merge/i.test(line))).toEqual([]);
    expect(Object.keys(WORKER_CRON_MONITORS).filter((key) => /merge/i.test(key))).toEqual([]);
    expect(Object.keys(taskList).filter((key) => /merge/i.test(key))).toEqual([]);
  });

  const uuidAt = (n: number) => uuid(900 + n);

  it("runs the merge stage after the tidy with the run's embedder, and the result carries both stages' counts", async () => {
    const f = fakes(rows(3), answerAll(), {}, [
      { from: uuidAt(2), into: uuidAt(1), similarity: 0.99 },
    ]);
    const result = await runOccupationNormalizeTask(fakeDb, f.deps);
    expect(result).toMatchObject({
      picked: 3,
      normalized: 3,
      merge: { compared: 1, merged: 1, deferred: 0, skipped: 0, refused: 0 },
    });
    expect(f.candidates).toHaveBeenCalledTimes(1);
    expect(f.candidates.mock.calls[0]?.[1]).toEqual({ model: "fake-embedder" });
    expect(f.merge.mock.calls[0]?.[1]).toMatchObject({ model: "fake-embedder" });
    // The re-embed (the tidy's last step) happened before the merge read.
    const reembedOrder = f.reembed.mock.invocationCallOrder[0] ?? Number.NaN;
    const readOrder = f.candidates.mock.invocationCallOrder[0] ?? Number.NaN;
    expect(reembedOrder).toBeLessThan(readOrder);
  });

  it("AC12 — a night with nothing to tidy still runs the merge stage; the merge's own `model` seam wins over the run's", async () => {
    const f = fakes([], answerAll(), {}, [{ from: uuidAt(2), into: uuidAt(1), similarity: 0.99 }]);
    const result = await runOccupationNormalizeTask(fakeDb, f.deps);
    expect(result.picked).toBe(0);
    expect(result.merge).toEqual({ compared: 1, merged: 1, deferred: 0, skipped: 0, refused: 0 });

    const own = fakes([], answerAll(), {
      merge: { candidates: (async () => []) as never, model: "other-embedder" },
    });
    await runOccupationNormalizeTask(fakeDb, own.deps);
    expect(own.candidates).not.toHaveBeenCalled();
  });

  it("AC13 — the all-failed night runs the merge stage first and throws after it, with counts only", async () => {
    const dead = fakes(
      rows(20),
      async () => {
        throw new Error(`provider said ${SENTINEL}`);
      },
      {},
      [{ from: uuidAt(2), into: uuidAt(1), similarity: 0.99 }],
    );
    await expect(runOccupationNormalizeTask(fakeDb, dead.deps)).rejects.toThrow(
      "occupation:normalize: 0 of 20 rows marked across 1 attempts",
    );
    expect(dead.candidates).toHaveBeenCalledTimes(1);
    expect(dead.merge).toHaveBeenCalledTimes(1);
  });
});

describe("shouldFailRun", () => {
  const base: OccupationNormalizeResult = {
    picked: 20,
    attempts: 1,
    normalized: 0,
    notAnOccupation: 0,
    failed: 20,
    reembedded: 0,
    unembedded: 0,
    byLang: { ja: 0, en: 0, zhHans: 0, zhHant: 0, other: 0 },
  };

  it("AC6 — fails only the night with attempts and no mark at all", () => {
    expect(shouldFailRun(base)).toBe(true);
    expect(shouldFailRun({ ...base, normalized: 1, failed: 19 })).toBe(false);
    expect(shouldFailRun({ ...base, notAnOccupation: 1, failed: 19 })).toBe(false);
    expect(shouldFailRun({ ...base, picked: 0, attempts: 0, failed: 0 })).toBe(false);
  });

  it("AC6 — the task body throws that night with counts only, and returns the result otherwise", async () => {
    const dead = fakes(rows(20), async () => {
      throw new Error(`provider said ${SENTINEL}`);
    });
    await expect(runOccupationNormalizeTask(fakeDb, dead.deps)).rejects.toThrow(
      "occupation:normalize: 0 of 20 rows marked across 1 attempts",
    );
    try {
      await runOccupationNormalizeTask(
        fakeDb,
        fakes(rows(20), async () => {
          throw new Error(`provider said ${SENTINEL}`);
        }).deps,
      );
    } catch (error) {
      expect(String(error)).not.toContain(SENTINEL);
      expect(String(error)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/);
    }
    const alive = fakes(rows(20), answerAll());
    await expect(runOccupationNormalizeTask(fakeDb, alive.deps)).resolves.toMatchObject({
      normalized: 20,
    });
  });
});
