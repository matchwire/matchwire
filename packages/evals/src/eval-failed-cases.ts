import { z } from "zod";
import { isRecord, renameProviderErrors } from "./promptfoo-provider-errors";

/**
 * The failed-case report: which case failed, on which assert, and
 * what the grader said. Promptfoo's own table cuts the reason short, and the
 * nightly keeps that table out of its log (eval-live.ts). Reporting NEVER
 * changes a verdict: every field below is optional and a row without them
 * reports "no recorded reason".
 *
 * The same report rides the check run's annotations, which outlive the job
 * log and the uploaded results. A grader's or a model's words reach the
 * runner by two roads, and neither lets them act. An annotation is built by
 * `workflowCommandLine`, so they cannot end the line or decode into another
 * one. A log line is built by `formatFailedCase`, which passes it through
 * `logLine`: the runner reads a step's output line as a command when the line
 * holds `##[` anywhere or opens with `::`, and a line that left `logLine` does
 * neither. And a row is read through `renameProviderErrors` here, not only at
 * the nightly's entrance: a results file that skipped the entrance still
 * reports a refused call as the fixed sentence, never as the provider's own
 * wording (ADR-0019).
 *
 * A case whose every failed assert carries Promptfoo's own grader mark
 * (`metadata.graderError`) was not graded: the grader returned no verdict —
 * an empty reply, a refused call, a reply Promptfoo could not read. The
 * report says so and adds the grader's token counts, which tell an output
 * ceiling spent on reasoning from an empty answer. It reads the mark, never
 * the reason's wording, and the case still fails the floor.
 */

const REASON_MAX = 600;

/** The text of one annotation, as GitHub shows it. Longer loses its tail. */
export const ANNOTATION_MAX = 4000;

const componentSchema = z
  .object({
    pass: z.boolean().optional(),
    reason: z.string().optional(),
    assertion: z
      .object({ type: z.string().optional(), metric: z.string().optional() })
      .passthrough()
      .nullish(),
    metadata: z.unknown().optional(),
    tokensUsed: z.unknown().optional(),
  })
  .passthrough();

const reportRowSchema = z
  .object({
    description: z.string().optional(),
    testCase: z.object({ description: z.string().optional() }).passthrough().nullish(),
    error: z.string().nullish(),
    gradingResult: z
      .object({
        reason: z.string().optional(),
        componentResults: z.array(z.unknown()).nullish(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

/** What the grader's call spent, when the results record both counts as numbers. */
export interface GraderTokens {
  completion: number;
  reasoning: number;
}

export interface FailedAssert {
  type: string;
  metric: string | undefined;
  reason: string;
  /** Present when Promptfoo marked the assert as one its grader gave no verdict on. */
  noVerdict?: { tokens: GraderTokens | undefined };
}

export interface FailedCase {
  lane: string;
  description: string;
  asserts: FailedAssert[];
}

const NO_REASON = "no recorded reason";

function oneLine(text: string | undefined | null): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  if (flat.length === 0) return NO_REASON;
  return flat.length > REASON_MAX ? `${flat.slice(0, REASON_MAX)}…` : flat;
}

function graderTokens(tokensUsed: unknown): GraderTokens | undefined {
  if (!isRecord(tokensUsed) || !isRecord(tokensUsed.completionDetails)) return undefined;
  const completion = tokensUsed.completion;
  const reasoning = tokensUsed.completionDetails.reasoning;
  return typeof completion === "number" &&
    Number.isFinite(completion) &&
    typeof reasoning === "number" &&
    Number.isFinite(reasoning)
    ? { completion, reasoning }
    : undefined;
}

/**
 * True when the grader returned no verdict on the case: every failed assert
 * carries Promptfoo's grader mark. One unmarked failed assert makes it an
 * ordinary failure — a machine check that fails is the case's own failure.
 */
export function notGraded(failed: FailedCase): boolean {
  return (
    failed.asserts.length > 0 && failed.asserts.every((entry) => entry.noVerdict !== undefined)
  );
}

/** Describes one non-passing result row. Never throws, whatever the row's shape. */
export function describeFailedCase(row: unknown, lane: string): FailedCase {
  const parsed = reportRowSchema.safeParse(renameProviderErrors(row).results);
  if (!parsed.success) {
    return {
      lane,
      description: "(unnamed case)",
      asserts: [{ type: "unknown", metric: undefined, reason: NO_REASON }],
    };
  }
  const data = parsed.data;
  const asserts: FailedAssert[] = [];
  for (const raw of data.gradingResult?.componentResults ?? []) {
    const component = componentSchema.safeParse(raw);
    if (!component.success || component.data.pass === true) continue;
    asserts.push({
      type: component.data.assertion?.type ?? "unknown",
      metric: component.data.assertion?.metric,
      reason: oneLine(component.data.reason),
      ...(isRecord(component.data.metadata) && component.data.metadata.graderError === true
        ? { noVerdict: { tokens: graderTokens(component.data.tokensUsed) } }
        : {}),
    });
  }
  if (asserts.length === 0) {
    asserts.push({
      type: data.error ? "error" : "unknown",
      metric: undefined,
      reason: oneLine(data.error ?? data.gradingResult?.reason),
    });
  }
  return {
    lane,
    // On one line, like a reason: the name opens a log line of its own.
    description: (data.testCase?.description ?? data.description ?? "(unnamed case)").replace(
      /\s+/g,
      " ",
    ),
    asserts,
  };
}

function formatNoVerdict(tokens: GraderTokens | undefined): string {
  const spent =
    tokens === undefined
      ? ""
      : ` (completion ${tokens.completion} tokens, ${tokens.reasoning} of them reasoning)`;
  return `no grader verdict${spent}: `;
}

function formatAssert(entry: FailedAssert): string {
  const name = `${entry.type}${entry.metric === undefined ? "" : ` [${entry.metric}]`}`;
  const noVerdict = entry.noVerdict === undefined ? "" : formatNoVerdict(entry.noVerdict.tokens);
  return `${name}: ${noVerdict}${entry.reason}`;
}

const LINE_BREAKING = /[\p{Cc}\u2028\u2029]/gu;

/**
 * One line of the job log that the runner prints and never executes. The
 * runner takes a line as a command in two forms: `##[name]` found anywhere in
 * it, and `::name::` at its start once leading whitespace is dropped. So every
 * control character and line separator becomes a space, `##[` is written as
 * `## [`, and a line that would open with `::` gets a space between the two
 * colons. `%` stays as it is: the runner decodes it only inside a command, and
 * `%25` here would misquote the reason. A line with none of the three leaves
 * unchanged.
 */
function logLine(line: string): string {
  return line
    .replace(LINE_BREAKING, " ")
    .replaceAll("##[", "## [")
    .replace(/^(\s*):(?=:)/u, "$1: ");
}

/** Log lines for one failed case: a headline plus one line per failed assert. */
export function formatFailedCase(failed: FailedCase): string[] {
  return [
    `${failed.lane} / ${failed.description}${notGraded(failed) ? " — not graded" : ""}`,
    ...failed.asserts.map((entry) => `    ${formatAssert(entry)}`),
  ].map(logLine);
}

/** Every failed assert of one case as the tail of its annotation, in the log's own form. */
export function formatFailedAsserts(failed: FailedCase): string {
  return failed.asserts.map(formatAssert).join(" | ");
}

/**
 * One `::error::` or `::warning::` line for the runner. Whatever `message`
 * holds, the result is a single line whose command is the fixed prefix: every
 * control character and line separator becomes a space, and `%` is written as
 * `%25` because the runner decodes `%0A`, `%0D` and `%25` in a command's
 * message. No command property is ever built, so `message` is data only. Put
 * the fixed wording first: the cap cuts the tail.
 */
export function workflowCommandLine(level: "error" | "warning", message: string): string {
  const flat = message.replace(LINE_BREAKING, " ");
  const capped = flat.length > ANNOTATION_MAX ? `${flat.slice(0, ANNOTATION_MAX - 1)}…` : flat;
  return `::${level}::${capped.replaceAll("%", "%25")}`;
}
