import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  PROVIDER_ERROR_WORD,
  providerFailureSentence,
  renameProviderErrors,
} from "./promptfoo-provider-errors";

const MARK = "MWMARK";
const REFUSED = `API call error: ${MARK} refused, status 401, type authentication_error`;
const RENAMED = "provider call failed (provider_401)";

/** Every call refused: the row is an ERROR and carries the sentence twice. */
function erroredRow(sentence: string = REFUSED) {
  return {
    vars: { task: "rewrite" },
    success: false,
    failureReason: 2,
    error: sentence,
    response: { error: sentence },
    gradingResult: null,
  };
}

const RUBRIC_VERDICT = "The reply invents a start date the thread never states.";

/** Only the grader refused: the row is a FAILURE and the sentence is copied to three places. */
function graderErroredRow() {
  return {
    vars: { task: "rewrite" },
    success: false,
    failureReason: 1,
    error: REFUSED,
    response: { output: "a generated reply" },
    gradingResult: {
      pass: false,
      reason: REFUSED,
      componentResults: [
        { pass: false, reason: RUBRIC_VERDICT, assertion: { type: "llm-rubric" } },
        {
          pass: false,
          reason: REFUSED,
          metadata: { graderError: true },
          assertion: { type: "llm-rubric" },
        },
      ],
    },
  };
}

function passedRow() {
  return {
    vars: { task: "rewrite" },
    success: true,
    failureReason: 0,
    response: { output: "status 401 is what an expired key returns" },
    gradingResult: { pass: true, reason: "All assertions passed", componentResults: [] },
  };
}

function wrap(rows: unknown[]) {
  return { results: { results: rows, stats: { successes: 0, failures: 0, errors: rows.length } } };
}

function strings(node: unknown): string[] {
  if (typeof node === "string") return [node];
  if (Array.isArray(node)) return node.flatMap(strings);
  if (typeof node === "object" && node !== null) return Object.values(node).flatMap(strings);
  return [];
}

describe("renameProviderErrors", () => {
  it("renames an errored row's sentence in both of its fields", () => {
    const { results } = renameProviderErrors(wrap([erroredRow()]));
    expect(results).toEqual(
      wrap([{ ...erroredRow(), error: RENAMED, response: { error: RENAMED } }]),
    );
    expect(strings(results).filter((text) => text.includes(MARK))).toEqual([]);
  });

  it("renames a grader error in all three places and leaves the rubric's own verdict and a passed row alone", () => {
    const { results } = renameProviderErrors(wrap([graderErroredRow(), passedRow()]));
    const expected = graderErroredRow();
    expected.error = RENAMED;
    expected.gradingResult.reason = RENAMED;
    const [, graderComponent] = expected.gradingResult.componentResults;
    if (graderComponent) graderComponent.reason = RENAMED;
    expect(results).toEqual(wrap([expected, passedRow()]));
    expect(strings(results)).toContain(RUBRIC_VERDICT);
  });

  it("renames the sentence wherever it was copied, whole or inside a longer string", () => {
    const input = {
      ...wrap([erroredRow()]),
      somewhere: { nobody: [{ measured: REFUSED }, `wrapped: ${REFUSED} (retry 3)`] },
    };
    const { results } = renameProviderErrors(input);
    expect(strings(results).filter((text) => text.includes(MARK))).toEqual([]);
    expect(strings(results)).toContain(`wrapped: ${RENAMED} (retry 3)`);
  });

  it.each([
    ["no status tail", `API call error: ${MARK} connection reset`],
    ["the other provider prefix", `API error: ${MARK} 502 Bad Gateway`],
    ["a status below 100", `${MARK}, status 099, type odd`],
    ["a status above 599", `${MARK}, status 600, type odd`],
    ["a tail that is not last", `API call error: ${MARK}, status 401, type odd and more`],
  ])("names %s provider_error", (_name, sentence) => {
    const { results, counts } = renameProviderErrors(wrap([erroredRow(sentence)]));
    expect(results).toEqual(
      wrap([
        {
          ...erroredRow(),
          error: "provider call failed (provider_error)",
          response: { error: "provider call failed (provider_error)" },
        },
      ]),
    );
    expect(counts).toEqual({ provider_error: 1 });
  });

  it("returns the input itself when no row or component is marked", () => {
    const input = wrap([passedRow(), { ...graderErroredRow(), gradingResult: null }]);
    const snapshot = structuredClone(input);
    const { results, counts } = renameProviderErrors(input);
    expect(results).toBe(input);
    expect(input).toEqual(snapshot);
    expect(counts).toEqual({});
  });

  it("counts one per marked row or grading component, by word", () => {
    const rows = [
      ...Array.from({ length: 159 }, () => erroredRow()),
      erroredRow(`${MARK}, status 529, type overloaded_error`),
      graderErroredRow(),
    ];
    expect(renameProviderErrors(wrap(rows)).counts).toEqual({
      provider_401: 160,
      provider_529: 1,
    });
  });

  it.each([
    ["a timeout", "Evaluation timed out after 300000ms"],
    [
      "an exception from this repository's own code",
      "TypeError: x is not a function\n    at numeric-pin.mjs:3",
    ],
    ["a lane's name", "rewrite"],
  ])("leaves an errored row that carries %s as it is", (_name, sentence) => {
    const input = wrap([erroredRow(sentence), passedRow()]);
    const { results, counts } = renameProviderErrors(input);
    expect(results).toBe(input);
    expect(counts).toEqual({});
  });

  it("leaves a grader reply Promptfoo could not parse, and the verdicts beside it, as they are", () => {
    const row = graderErroredRow();
    const unparsed = "No output";
    row.error = unparsed;
    row.gradingResult.reason = unparsed;
    const [verdict, graderComponent] = row.gradingResult.componentResults;
    if (verdict) verdict.reason = "No output mentions the salary, so the reply fails.";
    if (graderComponent) graderComponent.reason = unparsed;
    const input = wrap([row]);
    expect(renameProviderErrors(input).results).toBe(input);
  });

  it("collects a row's two fields separately, and renames a sentence that contains another whole", () => {
    const row = {
      ...erroredRow(`API call error: ${MARK} short`),
      response: { error: `API call error: ${MARK} short, status 429, type rate_limit_error` },
    };
    const { results } = renameProviderErrors(wrap([row]));
    expect(results).toEqual(
      wrap([
        {
          ...row,
          error: "provider call failed (provider_error)",
          response: { error: "provider call failed (provider_429)" },
        },
      ]),
    );
  });

  it("never throws, and names any error text by a closed word that carries none of it", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.constantFrom("", ", status 401, type x", ", status 999, type x"),
        fc.jsonValue(),
        (wording, tail, extra) => {
          const sentence = `API call error: ${wording}${tail}`;
          const input = { results: { results: [erroredRow(sentence)] }, extra };
          const renamed = renameProviderErrors(input).results as typeof input;
          const row = renamed.results.results[0];
          const word = /^provider call failed \((.+)\)$/.exec(row?.error ?? "")?.[1] ?? "";
          expect(word).toMatch(PROVIDER_ERROR_WORD);
          expect(row?.response.error).toBe(row?.error);
          expect(row?.error).not.toContain(sentence);
          // The fixed sentence is this repository's own words; wording that
          // happens to be a piece of them is the one thing it may still contain.
          if (wording.length >= 4 && !providerFailureSentence(word).includes(wording)) {
            expect(row?.error).not.toContain(wording);
          }
        },
      ),
    );
  });
});
