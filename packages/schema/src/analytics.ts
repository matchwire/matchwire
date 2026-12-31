import { z } from "zod";
import { writtenBy } from "./text-author";
import type { MatchOutcomeKind } from "./capture";
import { candidacyStateCountsSchema } from "./pipeline";

/**
 * Output mirrors for the employer analytics MCP tools: Zod mirrors of the
 * `@matchwire/db` read-model shapes (`EmployerActivitySummary`
 * / `JobFunnelSummary`), compile-pinned in `packages/mcp` via typed
 * conversion functions, so drift is a type error. No `Date` fields exist in
 * these shapes, so no ISO conversion.
 * Additive exports only.
 *
 * The window shape is the privacy boundary (ADR-0084): only employer-visible
 * positive engagement, funnel facts, and the organization's own operations can
 * EXIST here — negative (`not_interested`, `dismissed`) and weak (`saved`)
 * interest verbs and availability signals have no field to land in.
 */

const eventCountField = z.int().min(0).describe("Event count in this window (zero-filled).");

/**
 * This shape is compile-time exhaustive over the locked 5-kind
 * `match_outcomes` vocabulary: adding a kind to `matchOutcomeKindSchema`
 * breaks it until the count key is added too.
 */
const matchOutcomeCountsShape = {
  mutual_interest: eventCountField,
  agreed: eventCountField,
  hired: eventCountField,
  withdrawn: eventCountField,
  declined: eventCountField,
} satisfies Record<MatchOutcomeKind, typeof eventCountField>;

/** One window of the participation report (mirror of `@matchwire/db`'s `EmployerActivityWindow`). */
export const employerActivityWindowSchema = z
  .strictObject({
    impressions: z
      .strictObject({
        total: z
          .int()
          .min(0)
          .describe(
            "People who saw the company's items, including staff viewing candidates. Each person counts once across all views in this period.",
          ),
        bySurface: z
          .record(writtenBy("matchwire", z.string()), z.int().min(0))
          .describe(
            "Distinct people shown per surface. On a surface where the organization views " +
              "people, the people counted are its own members. The surface vocabulary is free " +
              "(locked in the writers, not a schema enum); a surface with no events in the " +
              "window reads as 0.",
          ),
      })
      .describe(
        "Exposure reach: distinct people, overall and per surface — not a count of serves.",
      ),
    interestsReceived: z
      .int()
      .min(0)
      .describe(
        "Applications for the company's jobs. Only person_to_job events with interested count.",
      ),
    interestsSent: z.int().min(0).describe("The organization's own job proposals (job_to_person)."),
    applications: z
      .int()
      .min(0)
      .describe(
        "Number of selections opened, including past selections with a recorded change even after account deletion.",
      ),
    outcomes: z
      .strictObject(matchOutcomeCountsShape)
      .describe("Match-outcome counts, zero-filled over the locked 5-kind vocabulary."),
  })
  .describe(
    "One window of the employer participation report. Only positive engagement exists in " +
      "this shape: suppressed signals (negative/weak interest verbs, availability) have no " +
      "field to land in.",
  );
export type EmployerActivityWindowOutput = z.infer<typeof employerActivityWindowSchema>;

/** The participation report (mirror of `@matchwire/db`'s `EmployerActivitySummary`): both fixed windows. */
export const employerActivitySummarySchema = z
  .strictObject({
    total: employerActivityWindowSchema.describe("All-time counts."),
    last30d: employerActivityWindowSchema.describe(
      "Counts for the last 30 days by time of the event.",
    ),
  })
  .describe(
    "The organization's participation report over the two fixed windows: all-time and last 30 days.",
  );
export type EmployerActivitySummaryOutput = z.infer<typeof employerActivitySummarySchema>;

/** One row of the per-job reached-stage funnel (mirror of `@matchwire/db`'s `JobFunnelSummary`). */
export const jobFunnelSummarySchema = z
  .strictObject({
    jobId: z.uuid().describe("Job ID for this hiring summary."),
    title: writtenBy("company", z.string()).describe("Current job title."),
    published: z.boolean().describe("True for a published job, false for a draft."),
    reached: candidacyStateCountsSchema.describe(
      "Selections that reached each state, including zeros. A confirmed interview counts toward interviewing even if cancelled later. A selection can skip a stage. Deleting an account preserves these counts.",
    ),
  })
  .describe(
    'One job\'s "reached stage" funnel: erasure-proof historical counts, unlike the live ' +
      "current-state counts of list_job_pipelines.",
  );
export type JobFunnelSummaryOutput = z.infer<typeof jobFunnelSummarySchema>;
