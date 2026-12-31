import { describe, expect, it } from "vitest";
import { parseEscoCsv } from "./occupation-data";
import {
  escoOccupationUrl,
  type FetchLike,
  fetchEscoDescriptions,
  formatCsvCell,
  parseLabelCells,
  readEnglishDescription,
  renderEscoCsv,
} from "./fetch-esco-descriptions";

const FIVE_COLUMN_CSV = `conceptUri,iscoGroup,preferredLabel,altLabels,hiddenLabels
http://x/a,2511,technical director,"head of technical department
technical manager",
http://x/b,,"data engineer, senior",,
http://x/c,3512,help desk agent,,hidden one
`;

function response(status: number, payload: unknown): ReturnType<FetchLike> {
  return Promise.resolve({ status, json: () => Promise.resolve(payload) });
}

const withDescription = (literal: string) => ({ description: { en: { literal } } });

describe("parseLabelCells + renderEscoCsv", () => {
  it("renders the six-column CSV — quoting commas, quotes and multi-line cells, LF-terminated — and the importer reads it back", () => {
    const rows = parseLabelCells(FIVE_COLUMN_CSV);
    expect(rows.map((row) => row.conceptUri)).toEqual(["http://x/a", "http://x/b", "http://x/c"]);
    const csv = renderEscoCsv(
      rows,
      new Map([
        ["http://x/a", 'Directors realise visions.\nThey coordinate units, e.g. "scene".'],
        ["http://x/b", "Engineers build pipelines, warehouses and lakes."],
        ["http://x/c", "Agents answer the first line."],
      ]),
    );
    expect(csv).toBe(
      `conceptUri,iscoGroup,preferredLabel,altLabels,hiddenLabels,description
http://x/a,2511,technical director,"head of technical department
technical manager",,"Directors realise visions.
They coordinate units, e.g. ""scene""."
http://x/b,,"data engineer, senior",,,"Engineers build pipelines, warehouses and lakes."
http://x/c,3512,help desk agent,,hidden one,Agents answer the first line.
`,
    );
    // The importer's parser reads the rendered file: same rows, descriptions on.
    const parsed = parseEscoCsv(csv);
    expect(parsed.map((row) => [row.uri, row.description])).toEqual([
      ["http://x/a", 'Directors realise visions.\nThey coordinate units, e.g. "scene".'],
      ["http://x/b", "Engineers build pipelines, warehouses and lakes."],
      ["http://x/c", "Agents answer the first line."],
    ]);
    expect(parsed[0]?.altLabels).toEqual(["head of technical department", "technical manager"]);
    expect(parsed[2]?.hiddenLabels).toEqual(["hidden one"]);
  });

  it("accepts the six-column file as input too (a re-run replaces every description) and refuses any other header", () => {
    const rows = parseLabelCells(FIVE_COLUMN_CSV);
    const csv = renderEscoCsv(rows, new Map(rows.map((row) => [row.conceptUri, "old"])));
    expect(parseLabelCells(csv)).toEqual(rows);
    expect(() => parseLabelCells("conceptUri,preferredLabel\nhttp://x,dev\n")).toThrow(
      /unexpected ESCO CSV header/,
    );
  });

  it("refuses to render when a row has no description, naming the row", () => {
    const rows = parseLabelCells(FIVE_COLUMN_CSV);
    expect(() => renderEscoCsv(rows, new Map([["http://x/a", "only one"]]))).toThrow(
      /no description for http:\/\/x\/b — refusing to write/,
    );
    expect(() =>
      renderEscoCsv(
        rows,
        new Map([
          ["http://x/a", "a"],
          ["http://x/b", "   "],
          ["http://x/c", "c"],
        ]),
      ),
    ).toThrow(/no description for http:\/\/x\/b/);
  });

  it("quotes a cell only when a comma, quote or line break demands it", () => {
    expect(formatCsvCell("plain")).toBe("plain");
    expect(formatCsvCell("a, b")).toBe('"a, b"');
    expect(formatCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(formatCsvCell("two\nlines")).toBe('"two\nlines"');
  });
});

describe("fetchEscoDescriptions", () => {
  it("asks the ESCO API for the English resource of the vendored version", () => {
    expect(escoOccupationUrl("http://data.europa.eu/esco/occupation/abc")).toBe(
      "https://ec.europa.eu/esco/api/resource/occupation?uri=http%3A%2F%2Fdata.europa.eu%2Fesco%2Foccupation%2Fabc&language=en&selectedVersion=v1.2.1",
    );
  });

  it("retries a non-200 status and a transport error, and succeeds on the third attempt", async () => {
    const calls: string[] = [];
    let attempt = 0;
    const fetch: FetchLike = (url) => {
      calls.push(url);
      attempt += 1;
      if (attempt === 1) return response(503, {});
      if (attempt === 2) return Promise.reject(new Error("socket hang up"));
      return response(200, withDescription("  Third time lucky.  "));
    };
    const result = await fetchEscoDescriptions(["http://x/a"], { fetch, concurrency: 1 });
    expect(result.descriptions.get("http://x/a")).toBe("Third time lucky.");
    expect(result.retries).toBe(2);
    expect(calls).toHaveLength(3);
  });

  it("gives up after the attempts run out, naming the URI and the last failure", async () => {
    const fetch: FetchLike = () => response(500, {});
    await expect(
      fetchEscoDescriptions(["http://x/a"], { fetch, concurrency: 1, attempts: 2 }),
    ).rejects.toThrow(/failed 2 times for http:\/\/x\/a: HTTP 500/);
  });

  it("an empty English description is a refusal, not a retry", async () => {
    let callCount = 0;
    const fetch: FetchLike = () => {
      callCount += 1;
      return response(200, { description: { en: { literal: "" }, de: { literal: "Voll" } } });
    };
    await expect(fetchEscoDescriptions(["http://x/a"], { fetch })).rejects.toThrow(
      /no English description for http:\/\/x\/a — refusing to write/,
    );
    expect(callCount).toBe(1);
    expect(() => readEnglishDescription({ description: { fr: { literal: "x" } } }, "u")).toThrow(
      /no English description for u/,
    );
    expect(() => readEnglishDescription(null, "u")).toThrow(/no English description for u/);
  });

  it("walks every URI through a bounded pool and reports progress", async () => {
    const uris = Array.from({ length: 20 }, (_, i) => `http://x/${i}`);
    let inFlight = 0;
    let peak = 0;
    const fetch: FetchLike = async (url) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight -= 1;
      // The request URL carries the concept URI as its `uri` parameter.
      return response(200, withDescription(`about ${new URL(url).searchParams.get("uri")}`));
    };
    const progress: number[] = [];
    const result = await fetchEscoDescriptions(uris, {
      fetch,
      concurrency: 4,
      onProgress: (done) => progress.push(done),
    });
    expect(result.descriptions.size).toBe(20);
    expect(result.descriptions.get("http://x/7")).toBe("about http://x/7");
    expect(result.retries).toBe(0);
    expect(peak).toBeLessThanOrEqual(4);
    expect(progress.at(-1)).toBe(20);
  });
});
