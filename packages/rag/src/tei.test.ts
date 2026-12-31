import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { teiReranker } from "./tei";

const candidates = [
  { id: "a", text: "alpha" },
  { id: "b", text: "bravo" },
  { id: "c", text: "charlie" },
];

function mockFetch(body: unknown, ok = true, status = 200) {
  const fetchMock = vi.fn(() =>
    Promise.resolve({
      ok,
      status,
      json: () => Promise.resolve(body),
    } as Response),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("teiReranker", () => {
  let savedUrl: string | undefined;

  beforeEach(() => {
    savedUrl = process.env.TEI_URL;
    delete process.env.TEI_URL;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (savedUrl === undefined) delete process.env.TEI_URL;
    else process.env.TEI_URL = savedUrl;
  });

  it("maps TEI rank indices back to candidate ids, in TEI's order", async () => {
    mockFetch([
      { index: 2, score: 0.9 },
      { index: 0, score: 0.5 },
    ]);
    const result = await teiReranker({ baseUrl: "http://tei" }).rerank("q", candidates);
    expect(result).toEqual([
      { id: "c", score: 0.9 },
      { id: "a", score: 0.5 },
    ]);
  });

  it("respects topN", async () => {
    mockFetch([
      { index: 2, score: 0.9 },
      { index: 0, score: 0.5 },
      { index: 1, score: 0.1 },
    ]);
    const result = await teiReranker({ baseUrl: "http://tei" }).rerank("q", candidates, 1);
    expect(result.map((r) => r.id)).toEqual(["c"]);
  });

  it("ignores out-of-range indices", async () => {
    mockFetch([
      { index: 9, score: 0.9 },
      { index: 1, score: 0.4 },
    ]);
    const result = await teiReranker({ baseUrl: "http://tei" }).rerank("q", candidates);
    expect(result).toEqual([{ id: "b", score: 0.4 }]);
  });

  it("throws on a non-ok response", async () => {
    mockFetch("error", false, 500);
    await expect(teiReranker({ baseUrl: "http://tei" }).rerank("q", candidates)).rejects.toThrow(
      /500/,
    );
  });

  it("throws when no base url is configured", async () => {
    await expect(teiReranker({}).rerank("q", candidates)).rejects.toThrow(/TEI_URL/);
  });

  it("returns empty for no candidates without calling TEI", async () => {
    const fetchMock = mockFetch([]);
    expect(await teiReranker({ baseUrl: "http://tei" }).rerank("q", [])).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
