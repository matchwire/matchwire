import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { QueryEmbeddingMemo, queryEmbeddingMemoKey } from "./query-embedding-memo.server";

/**
 * The query-embedding memo's own rules, with the clock and the embedder
 * handed in: who may be answered from it, for how long, how many, and what it
 * never keeps. That a read through it returns and logs what a read without it
 * does is `search.server.integration.test.ts`'s.
 */

const WIDTH = 1536;

/** A full-width vector whose first number names who made it. */
function vectorOf(mark: number): number[] {
  const vector = new Array<number>(WIDTH).fill(0);
  vector[0] = mark;
  return vector;
}

/** An embedder that counts what it is asked and answers each ask with the next mark. */
function countingEmbedder() {
  const asked: string[][] = [];
  const embed = async (texts: string[]): Promise<number[][]> => {
    asked.push(texts);
    return texts.map(() => vectorOf(asked.length));
  };
  return { asked, embed };
}

function clock(start = 1_000_000) {
  let at = start;
  return {
    now: () => at,
    advance: (ms: number) => {
      at += ms;
    },
  };
}

/** A promise the test settles by hand — the provider's answer, held until the test lets it go. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

const QUERY = "Remote data infrastructure role";

describe("QueryEmbeddingMemo", () => {
  it("asks the embedder once for one person's repeated query", async () => {
    const { asked, embed } = countingEmbedder();
    const memo = new QueryEmbeddingMemo({ embed });

    const first = await memo.forPerson("person-a")([QUERY]);
    const second = await memo.forPerson("person-a")([QUERY]);

    expect(asked).toEqual([[QUERY]]);
    expect(second).toEqual(first);
  });

  it("never answers one person with another person's embedding", async () => {
    const { asked, embed } = countingEmbedder();
    const memo = new QueryEmbeddingMemo({ embed });

    const [mine] = await memo.forPerson("person-a")([QUERY]);
    const [theirs] = await memo.forPerson("person-b")([QUERY]);

    expect(asked).toHaveLength(2);
    expect(theirs?.[0]).toBe(2);
    expect(mine?.[0]).toBe(1);
  });

  it("never answers with an embedding another model made", async () => {
    const { asked, embed } = countingEmbedder();
    let model = "model-one";
    const memo = new QueryEmbeddingMemo({ embed, model: () => model });

    await memo.forPerson("person-a")([QUERY]);
    model = "model-two";
    const [afterSwitch] = await memo.forPerson("person-a")([QUERY]);

    expect(asked).toHaveLength(2);
    expect(afterSwitch?.[0]).toBe(2);
  });

  it("answers from the memo until ten minutes have passed, then asks again", async () => {
    const { asked, embed } = countingEmbedder();
    const time = clock();
    const memo = new QueryEmbeddingMemo({ embed, now: time.now });

    await memo.forPerson("person-a")([QUERY]);
    time.advance(10 * 60 * 1000 - 1);
    await memo.forPerson("person-a")([QUERY]);
    expect(asked).toHaveLength(1);

    time.advance(1);
    const [afterExpiry] = await memo.forPerson("person-a")([QUERY]);
    expect(asked).toHaveLength(2);
    expect(afterExpiry?.[0]).toBe(2);
  });

  it("keeps 256 embeddings and drops the oldest for the 257th", async () => {
    const { asked, embed } = countingEmbedder();
    const memo = new QueryEmbeddingMemo({ embed });
    const read = memo.forPerson("person-a");

    for (let index = 0; index < 257; index += 1) await read([`query ${index}`]);
    expect(asked).toHaveLength(257);

    // The newest and the second-oldest are still held; the oldest is gone.
    await read(["query 256"]);
    await read(["query 1"]);
    expect(asked).toHaveLength(257);
    await read(["query 0"]);
    expect(asked).toHaveLength(258);
  });

  it("two reads at the same moment share one ask and its answer", async () => {
    const provider = deferred<number[][]>();
    const embed = vi
      .fn<(texts: string[]) => Promise<number[][]>>()
      .mockImplementationOnce(() => provider.promise);
    const memo = new QueryEmbeddingMemo({ embed });

    const one = memo.forPerson("person-a")([QUERY]);
    const two = memo.forPerson("person-a")([QUERY]);
    provider.resolve([vectorOf(5)]);

    expect(await one).toEqual([vectorOf(5)]);
    expect(await two).toEqual([vectorOf(5)]);
    expect(embed).toHaveBeenCalledTimes(1);
  });

  it("keeps no failure: the reads waiting on a failed ask all get it, and the read after asks again", async () => {
    const failure = new Error("timed out");
    const provider = deferred<number[][]>();
    const embed = vi
      .fn<(texts: string[]) => Promise<number[][]>>()
      .mockImplementationOnce(() => provider.promise)
      .mockResolvedValue([vectorOf(9)]);
    const memo = new QueryEmbeddingMemo({ embed });

    const one = memo.forPerson("person-a")([QUERY]);
    const two = memo.forPerson("person-a")([QUERY]);
    provider.reject(failure);
    await expect(one).rejects.toBe(failure);
    await expect(two).rejects.toBe(failure);

    const [afterFailure] = await memo.forPerson("person-a")([QUERY]);
    await memo.forPerson("person-a")([QUERY]);
    expect(afterFailure?.[0]).toBe(9);
    expect(embed).toHaveBeenCalledTimes(2);
  });

  it("hands the options of a read to its embedder; a passed limit is kept as no answer and the next read asks again", async () => {
    type Embed = NonNullable<ConstructorParameters<typeof QueryEmbeddingMemo>[0]>["embed"];
    // Never answers: settles only when the signal it was handed fires.
    const silent: NonNullable<Embed> = (_texts, options) =>
      new Promise((_resolve, reject) => {
        const signal = options?.abortSignal;
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    const embed = vi
      .fn<NonNullable<Embed>>()
      .mockImplementationOnce(silent)
      .mockResolvedValue([vectorOf(9)]);
    const memo = new QueryEmbeddingMemo({ embed });
    const controller = new AbortController();
    const options = { abortSignal: controller.signal };

    const read = memo.forPerson("person-a")([QUERY], options);
    read.catch(() => {});
    expect(embed).toHaveBeenCalledWith([QUERY], options);
    const passed = new DOMException("the limit passed", "TimeoutError");
    controller.abort(passed);
    await expect(read).rejects.toBe(passed);

    const [afterLimit] = await memo.forPerson("person-a")([QUERY]);
    expect(afterLimit?.[0]).toBe(9);
    expect(embed).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["no vector", [] as number[][]],
    ["a vector of another width", [[1, 2, 3]]],
  ])(
    "keeps no unusable answer (%s): it goes back as it came and the next read asks again",
    async (_name, answer) => {
      const embed = vi.fn<(texts: string[]) => Promise<number[][]>>().mockResolvedValue(answer);
      const memo = new QueryEmbeddingMemo({ embed });

      expect(await memo.forPerson("person-a")([QUERY])).toEqual(answer);
      await memo.forPerson("person-a")([QUERY]);

      expect(embed).toHaveBeenCalledTimes(2);
    },
  );

  it("holds the query only as a digest — not while the ask is in flight, not once kept — and writes no log", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
    const provider = deferred<number[][]>();
    // A plain function: a mock would keep the query in its own call record.
    const embed = (): Promise<number[][]> => provider.promise;
    const memo = new QueryEmbeddingMemo({ embed, model: () => "model-one" });
    const everything = () =>
      inspect(memo, { depth: null, showHidden: true, maxArrayLength: null, maxStringLength: null });

    const pending = memo.forPerson("person-a")([QUERY]);
    expect(everything()).not.toContain(QUERY);
    provider.resolve([vectorOf(1)]);
    await pending;
    await memo.forPerson("person-a")([QUERY]);

    const held = everything();
    expect(held).not.toContain(QUERY);
    // The digest is what it holds, so the two checks above looked at the real store.
    const key = queryEmbeddingMemoKey("person-a", "model-one", QUERY);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(held).toContain(key);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
