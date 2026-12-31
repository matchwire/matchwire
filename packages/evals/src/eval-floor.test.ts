import fc from "fast-check";
import { describe, expect, it } from "vitest";
import promptfooCases from "../promptfoo/tests.mjs";
import {
  ANNOTATION_MAX,
  describeFailedCase,
  formatFailedAsserts,
  formatFailedCase,
  notGraded,
  workflowCommandLine,
} from "./eval-failed-cases";
import { checkFloor, expectedLanes } from "./eval-floor";
import { renameProviderErrors } from "./promptfoo-provider-errors";

/**
 * The floor's fixture: lanes named after real ones, with case counts of their
 * own. The floor reads no lane size, so the counts only make the runs below
 * read like nights.
 */
const LANES: Readonly<Record<string, number>> = {
  draft_conversation_reply: 9,
  draft_interest_note: 6,
  draft_profile_summary: 6,
  judge_job_fit: 8,
  propose_brief_revision: 7,
  rewrite: 6,
};
const EVERY_LANE = Object.keys(LANES).sort();

interface Row {
  vars: Record<string, unknown>;
  success?: boolean;
  error?: string;
  testCase?: { description: string };
  gradingResult?: unknown;
}

/** A full run over the fixture's lanes, failing the first `n` cases of each named lane. */
function run(failures: Record<string, number>): { results: { results: Row[] } } {
  const rows: Row[] = [];
  for (const [lane, caseCount] of Object.entries(LANES)) {
    for (let index = 0; index < caseCount; index += 1) {
      const failed = index < (failures[lane] ?? 0);
      rows.push({
        vars: { task: lane },
        success: !failed,
        testCase: { description: `${lane}-${index + 1}` },
        ...(failed
          ? {
              gradingResult: {
                pass: false,
                reason: "rubric failed",
                componentResults: [
                  { pass: true, reason: "ok", assertion: { type: "icontains", value: "x" } },
                  {
                    pass: false,
                    reason: "The reply invents a start date\nthat the thread never states.",
                    assertion: { type: "llm-rubric", value: "…" },
                  },
                ],
              },
            }
          : {}),
      });
    }
  }
  return { results: { results: rows } };
}

describe("every run judges every lane", () => {
  it("the diff-caused 6/9 of 2026-09-18 is red and names every failed case, on any lane", () => {
    const floor = checkFloor(
      run({
        draft_conversation_reply: 3,
        draft_profile_summary: 1,
        judge_job_fit: 1,
        propose_brief_revision: 1,
      }),
      EVERY_LANE,
    );
    expect(floor.ok).toBe(false);
    expect(floor.problems).toHaveLength(6);
    for (const name of [
      "draft_conversation_reply-1",
      "draft_conversation_reply-2",
      "draft_conversation_reply-3",
      "draft_profile_summary-1",
      "judge_job_fit-1",
      "propose_brief_revision-1",
    ]) {
      expect(floor.problems.join("\n")).toContain(name);
    }
    expect(floor.lines).toContain("draft_conversation_reply: 6/9");
  });

  it("a single failed case on any lane is red", () => {
    for (const lane of EVERY_LANE) {
      const floor = checkFloor(run({ [lane]: 1 }), EVERY_LANE);
      expect(floor.ok, lane).toBe(false);
      expect(floor.problems, lane).toHaveLength(1);
    }
  });

  it("a run where every case passed is green, with one line per lane", () => {
    const floor = checkFloor(run({}), EVERY_LANE);
    expect(floor).toEqual({
      ok: true,
      lines: EVERY_LANE.map((lane) => `${lane}: ${LANES[lane]}/${LANES[lane]}`),
      failedCases: [],
      problems: [],
    });
  });
});

describe("every lane the cases name must have results", () => {
  it("a lane missing from the results is red and named, though every case that ran passed", () => {
    const results = run({});
    results.results.results = results.results.results.filter((row) => row.vars.task !== "rewrite");
    const floor = checkFloor(results, EVERY_LANE);
    expect(floor.ok).toBe(false);
    expect(floor.problems).toEqual([expect.stringMatching(/^lane "rewrite" produced no results/)]);
  });

  it("a missing lane leads the failed cases, whatever the row order", () => {
    const results = run({ draft_interest_note: 2 });
    results.results.results = results.results.results.filter((row) => row.vars.task !== "rewrite");
    const { problems } = checkFloor(results, EVERY_LANE);
    expect(problems).toHaveLength(3);
    expect(problems[0]).toMatch(/^lane "rewrite" produced no results/);
  });

  it("an empty list of lanes is red, even over a run where every case passed", () => {
    const floor = checkFloor(run({}), []);
    expect(floor.ok).toBe(false);
    expect(floor.problems).toEqual([expect.stringMatching(/list of lanes .* is empty/)]);
  });

  it("the lanes are every vars.task the cases name, once each, and the real cases name some", () => {
    expect(
      expectedLanes([
        { vars: { task: "rewrite" } },
        { vars: { task: "rewrite" } },
        { vars: { task: "draft_interest_note" } },
        { vars: {} },
        { vars: { task: "" } },
        { vars: { task: 3 } },
      ]),
    ).toEqual(["draft_interest_note", "rewrite"]);
    expect(expectedLanes(promptfooCases).length).toBeGreaterThan(0);
  });
});

describe("wiring faults", () => {
  it("a taskless row fails the floor", () => {
    const results = run({});
    results.results.results.push({ vars: { text: "orphan" }, success: true });
    expect(checkFloor(results, EVERY_LANE).ok).toBe(false);
    expect(checkFloor(results, EVERY_LANE).problems.join("\n")).toMatch(/no vars\.task/);
  });

  it("zero rows fail the floor", () => {
    const verdict = checkFloor({ results: { results: [] } }, EVERY_LANE);
    expect(verdict.ok).toBe(false);
    expect(verdict.problems.join("\n")).toMatch(/no rows/);
  });

  it("a shape-mismatched results JSON throws (the CLI fails closed)", () => {
    expect(() => checkFloor({}, EVERY_LANE)).toThrow();
    expect(() => checkFloor({ results: { results: "nope" } }, EVERY_LANE)).toThrow();
  });
});

describe("an errored case counts as a failure", () => {
  it("a row without `success` fails the floor and is reported with its error", () => {
    const results = run({});
    const row = results.results.results.find((candidate) => candidate.vars.task === "rewrite");
    if (!row) throw new Error("fixture has no rewrite row");
    delete row.success;
    row.error = "API error: 529 overloaded";
    const verdict = checkFloor(results, EVERY_LANE);
    expect(verdict.ok).toBe(false);
    expect(verdict.failedCases).toHaveLength(1);
    expect(verdict.failedCases[0]?.asserts).toEqual([
      { type: "error", metric: undefined, reason: "API error: 529 overloaded" },
    ]);
  });
});

describe("a row the provider refused, read after the nightly's entrance renamed it", () => {
  it("still fails the floor, and the reason line is the renamed sentence", () => {
    const results = run({});
    const row = results.results.results.find((candidate) => candidate.vars.task === "rewrite");
    if (!row) throw new Error("fixture has no rewrite row");
    const refused = "API call error: MWMARK refused, status 401, type authentication_error";
    Object.assign(row, { success: false, failureReason: 2, error: refused });
    Object.assign(row, { response: { error: refused } });
    const verdict = checkFloor(renameProviderErrors(results).results, EVERY_LANE);
    expect(verdict.ok).toBe(false);
    expect(verdict.failedCases.flatMap(formatFailedCase)).toEqual([
      "rewrite / rewrite-1",
      "    error: provider call failed (provider_401)",
    ]);
  });
});

describe("the failed-case report", () => {
  it("names the lane, the case, the failed assert's type and metric, and the grader's reason on one line", () => {
    const failed = describeFailedCase(
      {
        testCase: { description: "reply-ja-start-date" },
        gradingResult: {
          componentResults: [
            { pass: true, reason: "fine", assertion: { type: "icontains" } },
            {
              pass: false,
              reason: "too long",
              assertion: { type: "javascript", metric: "length-cap: 4000" },
            },
            { pass: false, reason: "invents\n a date", assertion: { type: "llm-rubric" } },
          ],
        },
      },
      "draft_conversation_reply",
    );
    expect(formatFailedCase(failed)).toEqual([
      "draft_conversation_reply / reply-ja-start-date",
      "    javascript [length-cap: 4000]: too long",
      "    llm-rubric: invents a date",
    ]);
  });

  it("truncates a long reason", () => {
    const failed = describeFailedCase(
      { gradingResult: { componentResults: [{ pass: false, reason: "x".repeat(5000) }] } },
      "rewrite",
    );
    expect(failed.asserts[0]?.reason.length).toBe(601);
    expect(formatFailedCase(failed)[0]).toBe("rewrite / (unnamed case)");
  });

  it.each([
    ["an empty row", {}],
    ["null", null],
    ["a string", "row"],
    ["null gradingResult", { gradingResult: null }],
    ["componentResults of junk", { gradingResult: { componentResults: [null, 3, "x", {}] } }],
    ["a wrong-typed description", { description: 7, testCase: "nope" }],
  ])("never throws and reports no recorded reason for %s", (_name, row) => {
    const failed = describeFailedCase(row, "rewrite");
    expect(failed.asserts.length).toBeGreaterThan(0);
    expect(failed.asserts.at(-1)?.reason).toBe("no recorded reason");
  });

  it("a row the report cannot read leaves the verdict unchanged", () => {
    const withReport = run({ rewrite: 1 });
    const withoutReport = run({ rewrite: 1 });
    for (const row of withoutReport.results.results) {
      delete row.testCase;
      delete row.gradingResult;
    }
    expect(checkFloor(withoutReport, EVERY_LANE).ok).toBe(checkFloor(withReport, EVERY_LANE).ok);
    expect(checkFloor(withoutReport, EVERY_LANE).problems).toHaveLength(
      checkFloor(withReport, EVERY_LANE).problems.length,
    );
  });
});

describe("the annotation of a failed case", () => {
  const twoFailedAsserts = {
    pass: false,
    componentResults: [
      { pass: true, reason: "fine", assertion: { type: "icontains" } },
      {
        pass: false,
        reason: "too long",
        assertion: { type: "javascript", metric: "length-cap: 4000" },
      },
      { pass: false, reason: "invents\n a date", assertion: { type: "llm-rubric" } },
    ],
  };

  it("names the case and every failed assert with its reason", () => {
    const results = run({});
    const row = results.results.results.find((candidate) => candidate.vars.task === "rewrite");
    if (!row) throw new Error("fixture has no rewrite row");
    Object.assign(row, { success: false, gradingResult: twoFailedAsserts });
    const verdict = checkFloor(results, EVERY_LANE);
    const tail =
      "Failed asserts: javascript [length-cap: 4000]: too long | llm-rubric: invents a date";
    expect(verdict.problems).toEqual([
      `lane "rewrite" case "rewrite-1" did not pass — every case must pass its rubric (ADR-0019). ${tail}`,
    ]);
  });

  it("a case name with a line break stays on its own log line", () => {
    const failed = describeFailedCase(
      { testCase: { description: "reply\n::error::planted" } },
      "rewrite",
    );
    expect(formatFailedCase(failed)[0]).toBe("rewrite / reply ::error::planted");
  });

  it("a wiring fault leads the failed cases, whatever the row order", () => {
    const results = run({ rewrite: 2 });
    results.results.results.push({ vars: { text: "orphan" }, success: true });
    const { problems } = checkFloor(results, EVERY_LANE);
    expect(problems).toHaveLength(3);
    expect(problems[0]).toMatch(/no vars\.task/);
  });

  it("a refused call that skipped the nightly's entrance is still reported as the fixed sentence", () => {
    const results = run({});
    const row = results.results.results.find((candidate) => candidate.vars.task === "rewrite");
    if (!row) throw new Error("fixture has no rewrite row");
    const refused = "API call error: MWMARK refused, status 401, type authentication_error";
    Object.assign(row, { success: false, failureReason: 2, error: refused });
    Object.assign(row, { response: { error: refused } });
    const verdict = checkFloor(results, EVERY_LANE);
    const reported = [...verdict.problems, ...verdict.failedCases.flatMap(formatFailedCase)];
    expect(reported.join("\n")).not.toMatch(/MWMARK|authentication_error/);
    expect(reported).toEqual([
      expect.stringMatching(/Failed asserts: error: provider call failed \(provider_401\)$/),
      "rewrite / rewrite-1",
      "    error: provider call failed (provider_401)",
    ]);
  });
});

describe("a case the grader returned no verdict on (the night of 2026-12-01, run 46730519873)", () => {
  const LANE = "judge_job_fit";
  const CASE = "fit-ja-supports-with-evidence";

  /** The grader's component as Promptfoo recorded it: the mark, and a ceiling spent on reasoning. */
  function marked(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      pass: false,
      reason: "No output",
      tokensUsed: { completion: 2048, completionDetails: { reasoning: 2048 } },
      metadata: { graderError: true },
      assertion: { type: "llm-rubric" },
      ...overrides,
    };
  }

  /** A full run whose one non-passing row failed as the 12-01 case did, its machine checks passing. */
  function night(components: unknown[]) {
    const results = run({});
    const row = results.results.results.find((candidate) => candidate.vars.task === LANE);
    if (!row) throw new Error(`fixture has no ${LANE} row`);
    Object.assign(row, {
      success: false,
      failureReason: 1,
      testCase: { description: CASE },
      gradingResult: {
        pass: false,
        componentResults: [
          { pass: true, reason: "ok", assertion: { type: "icontains" } },
          ...components,
        ],
      },
    });
    return results;
  }

  const unmarked = marked({ metadata: {} });

  it("fails the floor exactly as an ordinary failure does, and is reported as not graded with the grader's token counts", () => {
    const ungraded = checkFloor(night([marked()]), EVERY_LANE);
    const ordinary = checkFloor(night([unmarked]), EVERY_LANE);
    expect(ungraded.ok).toBe(false);
    expect(ungraded.lines).toEqual(ordinary.lines);
    expect(ungraded.problems).toHaveLength(1);
    expect(ungraded.failedCases.map(notGraded)).toEqual([true]);
    expect(ordinary.failedCases.map(notGraded)).toEqual([false]);
    expect(ungraded.failedCases[0]?.asserts).toEqual([
      {
        type: "llm-rubric",
        metric: undefined,
        reason: "No output",
        noVerdict: { tokens: { completion: 2048, reasoning: 2048 } },
      },
    ]);
    // The annotation and the log both say which kind of night it was.
    expect(ungraded.problems[0]).not.toBe(ordinary.problems[0]);
    expect(ungraded.problems[0]).toContain(LANE);
    expect(ungraded.problems[0]).toContain(CASE);
    expect(ungraded.problems[0]).toMatch(/2048\D+2048/);
    const [headline, assertLine] = ungraded.failedCases.flatMap(formatFailedCase);
    expect(headline).not.toBe(ordinary.failedCases.flatMap(formatFailedCase)[0]);
    expect(assertLine).toMatch(/2048\D+2048/);
  });

  it("reads the mark, not the reason's wording", () => {
    const reworded = checkFloor(
      night([marked({ reason: "Could not read the grader" })]),
      EVERY_LANE,
    );
    expect(reworded.failedCases.map(notGraded)).toEqual([true]);
    const sameWordsUnmarked = checkFloor(night([unmarked]), EVERY_LANE);
    expect(sameWordsUnmarked.failedCases[0]?.asserts[0]?.reason).toBe("No output");
    expect(sameWordsUnmarked.failedCases.map(notGraded)).toEqual([false]);
  });

  it("the annotation's own wording, apart from the asserts it quotes, tells not graded from failed", () => {
    /** The annotation with the quoted asserts cut off its tail. */
    function fixedWording(components: unknown[]): string {
      const verdict = checkFloor(night(components), EVERY_LANE);
      const [failed] = verdict.failedCases;
      if (!failed) throw new Error("fixture has no failed case");
      const [annotation] = verdict.problems;
      const quoted = formatFailedAsserts(failed);
      expect(annotation?.endsWith(quoted)).toBe(true);
      return (annotation ?? "").slice(0, -quoted.length);
    }
    expect(fixedWording([marked()])).not.toBe(fixedWording([unmarked]));
  });

  it("with an unmarked assert failing beside it is an ordinary failure, and only the marked assert carries the counts", () => {
    const machineCheck = { pass: false, reason: "missing", assertion: { type: "icontains" } };
    const mixed = checkFloor(night([machineCheck, marked()]), EVERY_LANE);
    const ordinary = checkFloor(night([machineCheck, unmarked]), EVERY_LANE);
    expect(mixed.ok).toBe(false);
    expect(mixed.failedCases.map(notGraded)).toEqual([false]);
    expect(mixed.failedCases[0]?.asserts.map((entry) => entry.noVerdict)).toEqual([
      undefined,
      { tokens: { completion: 2048, reasoning: 2048 } },
    ]);
    const [headline, machineLine, graderLine] = mixed.failedCases.flatMap(formatFailedCase);
    const [ordinaryHeadline, ordinaryMachineLine, ordinaryGraderLine] =
      ordinary.failedCases.flatMap(formatFailedCase);
    expect(headline).toBe(ordinaryHeadline);
    expect(machineLine).toBe(ordinaryMachineLine);
    expect(graderLine).not.toBe(ordinaryGraderLine);
  });

  it("a grader call the provider refused is not graded, under the renamed sentence", () => {
    const refused = "API call error: MWMARK refused, status 401, type authentication_error";
    const results = night([marked({ reason: refused, tokensUsed: undefined })]);
    const verdict = checkFloor(renameProviderErrors(results).results, EVERY_LANE);
    expect(verdict.ok).toBe(false);
    expect(verdict.failedCases.map(notGraded)).toEqual([true]);
    expect(verdict.failedCases[0]?.asserts).toEqual([
      {
        type: "llm-rubric",
        metric: undefined,
        reason: "provider call failed (provider_401)",
        noVerdict: { tokens: undefined },
      },
    ]);
    expect(verdict.problems.join("\n")).not.toMatch(/MWMARK|authentication_error/);
  });

  it.each([
    ["no token record", undefined],
    ["a token record of the wrong type", "2048"],
    ["counts that are not numbers", { completion: "2048", completionDetails: { reasoning: null } }],
    ["a completion count without its reasoning share", { completion: 2048 }],
    [
      "a count that is not finite",
      { completion: 2048, completionDetails: { reasoning: Number.NaN } },
    ],
  ])("never throws and reports no counts for %s", (_name, tokensUsed) => {
    const withCounts = checkFloor(night([marked()]), EVERY_LANE);
    const verdict = checkFloor(night([marked({ tokensUsed })]), EVERY_LANE);
    expect(verdict.failedCases.map(notGraded)).toEqual([true]);
    expect(verdict.failedCases[0]?.asserts[0]?.noVerdict).toEqual({ tokens: undefined });
    const [headline, assertLine] = verdict.failedCases.flatMap(formatFailedCase);
    expect(headline).toBe(withCounts.failedCases.flatMap(formatFailedCase)[0]);
    expect(assertLine).not.toMatch(/\d/);
  });

  it.each([
    ["a mark that is not true", { graderError: "true" }],
    ["metadata of the wrong type", "graderError"],
    ["null metadata", null],
  ])("reads %s as no mark", (_name, metadata) => {
    const verdict = checkFloor(night([marked({ metadata })]), EVERY_LANE);
    expect(verdict.ok).toBe(false);
    expect(verdict.failedCases.map(notGraded)).toEqual([false]);
  });
});

describe("the log lines of a failed case built from text the run does not control", () => {
  const hostile = fc.constantFrom(
    "##[error]",
    "##[stop-commands]",
    "##[add-mask]",
    "###[[",
    "::error::",
    "::",
    ":",
    "#",
    "[",
    " ",
    "\t",
    "\u001b[31m",
    "\u0085",
    "\u2028",
    "\n",
  );
  const text = fc
    .array(fc.oneof(hostile, fc.string({ unit: "binary" })), { maxLength: 8 })
    .map((parts) => parts.join(""));

  it("never hold a runner command: no ##[ anywhere, no leading ::, no control character", () => {
    fc.assert(
      fc.property(
        fc.record({
          lane: text,
          description: text,
          asserts: fc.array(
            fc.record({ type: text, metric: fc.option(text, { nil: undefined }), reason: text }),
            { maxLength: 4 },
          ),
        }),
        (failed) => {
          const lines = formatFailedCase(failed);
          expect(lines).toHaveLength(1 + failed.asserts.length);
          for (const line of lines) {
            expect(line).not.toContain("##[");
            expect(line).not.toMatch(/[\p{Cc}\u2028\u2029]/u);
            expect(line.trimStart().startsWith("::")).toBe(false);
          }
        },
      ),
    );
  });

  it("write ##[ as ## [ and a control character as a space, and leave % alone", () => {
    const failed = {
      lane: "rewrite",
      description: "rewrite-1",
      asserts: [{ type: "llm-rubric", metric: undefined, reason: "50% ##[error]x\u001b[31m" }],
    };
    expect(formatFailedCase(failed)).toEqual([
      "rewrite / rewrite-1",
      "    llm-rubric: 50% ## [error]x [31m",
    ]);
  });
});

describe("a workflow command line built from text the run does not control", () => {
  const FIXED = 'lane "rewrite" case "rewrite-1" did not pass. Failed asserts: llm-rubric: ';
  const hostile = fc.constantFrom(
    "\n",
    "\r",
    "\r\n",
    "\u2028",
    "\u2029",
    "\u0085",
    "\u001b[2K",
    "%",
    "%0A",
    "%0D",
    "%25",
    "::error::",
    "::add-mask::",
    "\n::error file=a.ts,line=1::",
    "%0A::warning::",
  );

  it("is one line, free of control characters, with every % escaped, under the fixed command", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("error" as const, "warning" as const),
        fc.array(fc.oneof(hostile, fc.string({ unit: "binary" })), { maxLength: 12 }),
        (level, parts) => {
          const line = workflowCommandLine(level, FIXED + parts.join(""));
          expect(line.startsWith(`::${level}::${FIXED}`)).toBe(true);
          expect(line).not.toMatch(/[\p{Cc}\u2028\u2029]/u);
          expect(line).not.toMatch(/%(?!25)/);
        },
      ),
    );
  });

  it("cuts a message past the cap at its tail and keeps the fixed wording", () => {
    const line = workflowCommandLine("error", FIXED + "x".repeat(ANNOTATION_MAX));
    expect(line).toBe(`::error::${FIXED}${"x".repeat(ANNOTATION_MAX - FIXED.length - 1)}…`);
    expect(workflowCommandLine("error", "%".repeat(ANNOTATION_MAX + 1))).toBe(
      `::error::${"%25".repeat(ANNOTATION_MAX - 1)}…`,
    );
    const atCap = "y".repeat(ANNOTATION_MAX);
    expect(workflowCommandLine("warning", atCap)).toBe(`::warning::${atCap}`);
  });
});
