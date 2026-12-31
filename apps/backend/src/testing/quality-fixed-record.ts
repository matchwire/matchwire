import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

export const CHECKS = [
  "authorization",
  "interest",
  "mutual-empty-chat",
  "candidate-ai-to-ui",
  "employer-ai-to-ui",
  "candidate-ui-to-mcp",
  "employer-ui-to-mcp",
  "slot-proposed",
  "slot-accepted",
  "slot-confirmed",
  "agreement-recorded",
  "agreement-proceeded",
  "agreement-slot-proposed",
  "agreement-slot-accepted",
  "agreement-slot-confirmed",
  "agreement-interview-continued",
  "agreement-verdict-recorded",
] as const;
export type Check = (typeof CHECKS)[number];
export const CORPUS = {
  candidateAgent: "Quality candidate agent greeting.",
  employerAgent: "Quality employer agent greeting.",
  candidateHuman: "Quality candidate human reply.",
  employerHuman: "Quality employer human reply.",
} as const;
export const PLAN = {
  version: "fixed-mcp-ui-v1",
  maxToolCalls: 40,
  timeZone: "Asia/Tokyo",
  checks: CHECKS,
  messages: CORPUS,
  slot: { daysAhead: 3, durationMinutes: 30 },
} as const;
export class QualityJourneyBudgetError extends Error {}
const resultSchema = z
  .strictObject({
    plan: z.custom<typeof PLAN>((value) => isDeepStrictEqual(value, PLAN)),
    sourceSha: z
      .string()
      .length(40)
      .regex(/^[a-f0-9]{40}$/),
    executionSha: z
      .string()
      .length(40)
      .regex(/^[a-f0-9]{40}$/),
    requestedChecks: z.literal(CHECKS.length),
    completedChecks: z.number().int().min(0).max(CHECKS.length),
    failedCheck: z.enum(CHECKS).nullable(),
    termination: z.enum([
      "initializing",
      "passed",
      "assertion_failure",
      "environment_error",
      "budget_exhausted",
      "invalid_input",
      "cleanup_error",
    ]),
    cleanup: z.enum(["pending", "passed", "failed"]),
  })
  .superRefine((record, ctx) => {
    if (
      record.termination === "passed" &&
      (record.completedChecks !== CHECKS.length ||
        record.cleanup !== "passed" ||
        record.failedCheck !== null)
    ) {
      ctx.addIssue({ code: "custom", message: "a pass requires every check and cleanup" });
    }
  });
export type JourneyResult = z.infer<typeof resultSchema>;
/** Replays only the complete, reviewed operation sequence, never instructions from artifacts. */
export function parseReplay(value: unknown): JourneyResult {
  return resultSchema.parse(value);
}
