import { z } from "zod";
import {
  type FailedCase,
  describeFailedCase,
  formatFailedAsserts,
  notGraded,
} from "./eval-failed-cases";

/**
 * A missing lane cannot fail a per-case rubric. Check that every expected lane produced
 * results before grading them, even when Promptfoo exits successfully. Report
 * configuration failures first because GitHub shows only ten error annotations per step.
 */

const rowSchema = z
  .object({
    vars: z
      .object({ task: z.string().min(1).optional() })
      .passthrough()
      .optional()
      .default({}),
    // An errored row may omit `success`; a missing flag is a non-success.
    success: z.boolean().optional().default(false),
  })
  .passthrough();

const resultsSchema = z.object({
  results: z.object({ results: z.array(z.unknown()) }),
});

export interface FloorVerdict {
  ok: boolean;
  /** Per-lane report lines, printed pass or fail. */
  lines: string[];
  /** Every non-passing case. */
  failedCases: FailedCase[];
  /** Failure reasons — non-empty iff `ok` is false. */
  problems: string[];
}

/** The lanes a run must have results for: every `vars.task` the cases name, once each. */
export function expectedLanes(cases: readonly { vars: Record<string, unknown> }[]): string[] {
  const lanes = new Set<string>();
  for (const { vars } of cases) {
    if (typeof vars.task === "string" && vars.task.length > 0) lanes.add(vars.task);
  }
  return [...lanes].sort();
}

/** Throws on a shape-mismatched results JSON (the CLI maps that to a non-zero exit). */
export function checkFloor(resultsJson: unknown, expected: readonly string[]): FloorVerdict {
  const rows = resultsSchema.parse(resultsJson).results.results;
  const problems: string[] = [];
  const caseProblems: string[] = [];
  const failedCases: FailedCase[] = [];
  const tallies = new Map<string, { successes: number; caseCount: number }>();
  let tasklessCount = 0;

  if (expected.length === 0) {
    problems.push(
      "the list of lanes that must have results is empty — a floor that expects no lane checks nothing.",
    );
  }
  if (rows.length === 0) {
    problems.push(
      "the results carry no rows — an eval that ran nothing is a wiring fault, not a pass.",
    );
  }

  for (const raw of rows) {
    const row = rowSchema.parse(raw);
    const lane = row.vars.task;
    if (lane === undefined) {
      tasklessCount += 1;
      continue;
    }
    const tally = tallies.get(lane) ?? { successes: 0, caseCount: 0 };
    tally.caseCount += 1;
    if (row.success) {
      tally.successes += 1;
    } else {
      const failed = describeFailedCase(raw, lane);
      failedCases.push(failed);
      const ungraded = notGraded(failed);
      const message = `lane "${lane}" case "${failed.description}" ${ungraded ? "was not graded" : "did not pass"}`;
      // The grader's and the model's words come last, so a cap cuts only them.
      const asserts = ` Failed asserts: ${formatFailedAsserts(failed)}`;
      const because = ungraded
        ? "the grader returned no verdict, and a case without a verdict has not passed its rubric"
        : "every case must pass its rubric";
      caseProblems.push(`${message} — ${because} (ADR-0019).${asserts}`);
    }
    tallies.set(lane, tally);
  }

  if (tasklessCount > 0) {
    problems.push(
      `${tasklessCount} result row(s) carry no vars.task — every Promptfoo case must name a shipped-prompt lane.`,
    );
  }
  for (const lane of expected) {
    if (!tallies.has(lane)) {
      problems.push(
        `lane "${lane}" produced no results — promptfoo/tests.mjs builds cases for it, and a lane that ran nothing has not passed (ADR-0019).`,
      );
    }
  }
  problems.push(...caseProblems);

  const lines = [...tallies.keys()].sort().map((lane) => {
    const { successes, caseCount } = tallies.get(lane) as { successes: number; caseCount: number };
    return `${lane}: ${successes}/${caseCount}`;
  });

  return { ok: problems.length === 0, lines, failedCases, problems };
}
