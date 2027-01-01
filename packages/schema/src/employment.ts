import { z } from "zod";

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

// A transfer is available only when recording the next hire.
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
