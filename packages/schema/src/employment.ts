import { z } from "zod";
import { employmentTypeSchema } from "./job";
import { schemaVersionV3Schema } from "./version";

/**
 * Canonical employment contract (ADR-0066).
 *
 * The durable person↔organization tenure record the candidacy machine
 * converts into: converting any candidacy creates an employment
 * (`source: "converted"`, `candidacyId` set), and one active tenure per
 * person per organization is structural — a conversion for a person who
 * already holds one requires an explicit decision to end it.
 */

/** Employment lifecycle: current-state, two states only. */
export const employmentStateSchema = z
  .enum(["active", "ended"])
  .describe('Employment state: "active" (ongoing tenure) or "ended".');
export type EmploymentState = z.infer<typeof employmentStateSchema>;

export const employmentSourceSchema = z
  .enum(["converted", "imported"])
  .describe(
    'Employment record source: "converted" (created by a candidacy reaching conversion; candidacyId required) or "imported" (backfilled from outside the pipeline; candidacyId forbidden).',
  );
export type EmploymentSource = z.infer<typeof employmentSourceSchema>;

export const employmentEndReasonSchema = z
  .enum(["resignation", "termination"])
  .describe('Why the employment ended: "resignation" or "termination".');
export type EmploymentEndReason = z.infer<typeof employmentEndReasonSchema>;

const ISO_DATE = z.iso.date();

// A command for conversion only. The versioned employment document stays unchanged.
export const endPriorEmploymentSchema = z.strictObject({
  id: z.uuid().describe("ID of the active employment to end, from candidacy.priorEmployment.id."),
  reason: z.enum(["resignation", "termination", "internal_move"]),
  endDate: ISO_DATE,
});
export type EndPriorEmployment = z.infer<typeof endPriorEmploymentSchema>;

/**
 * A transfer ends the prior employment on the day the new one starts. A
 * departure ends it on an earlier day. The writer compares the end with the
 * prior start, which only the stored row knows.
 */
export function validHireDates(end: EndPriorEmployment, startDate: string | undefined) {
  return (
    startDate !== undefined &&
    ISO_DATE.safeParse(startDate).success &&
    (end.reason === "internal_move" ? end.endDate === startDate : end.endDate < startDate)
  );
}

/**
 * The canonical employment document (`$id` …/employment/3 — major 3 dropped
 * `organizationId` and `requisitionId`). Refinements:
 * `endDate` and `endReason` are present iff `state = "ended"`;
 * `startDate ≤ endDate`; `candidacyId` is required iff `source =
 * "converted"`.
 */
export const employmentSchema = z
  .strictObject({
    schemaVersion: schemaVersionV3Schema,
    personId: z.uuid().describe("The employed person (persons.id, never PII)."),
    title: z.string().min(1).optional().describe("Role title (non-empty)."),
    employmentType: employmentTypeSchema.optional(),
    startDate: ISO_DATE.describe("Tenure start, ISO 8601 date (YYYY-MM-DD)."),
    endDate: ISO_DATE.optional().describe(
      'Tenure end, ISO 8601 date (YYYY-MM-DD). Present iff state = "ended".',
    ),
    state: employmentStateSchema,
    source: employmentSourceSchema,
    candidacyId: z
      .uuid()
      .optional()
      .describe(
        'The candidacy that converted into this employment. Required iff source = "converted".',
      ),
    endReason: employmentEndReasonSchema.optional(),
  })
  .refine((doc) => (doc.state === "ended") === (doc.endDate !== undefined), {
    message: 'endDate must be present iff state = "ended"',
    path: ["endDate"],
  })
  .refine((doc) => (doc.state === "ended") === (doc.endReason !== undefined), {
    message: 'endReason must be present iff state = "ended"',
    path: ["endReason"],
  })
  .refine((doc) => doc.endDate === undefined || doc.startDate <= doc.endDate, {
    message: "startDate must be <= endDate",
    path: ["endDate"],
  })
  .refine((doc) => (doc.source === "converted") === (doc.candidacyId !== undefined), {
    message: 'candidacyId must be present iff source = "converted"',
    path: ["candidacyId"],
  })
  .describe(
    "Canonical matchwire employment (strict at every nesting level; unknown keys rejected): the durable person-organization tenure record — one active tenure per person per organization.",
  );
export type Employment = z.infer<typeof employmentSchema>;
