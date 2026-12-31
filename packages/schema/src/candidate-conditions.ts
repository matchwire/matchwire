import { z } from "zod";
import { currentSalarySchema, desiredEmploymentTypesSchema } from "./candidate";
import { locationPreferenceSchema } from "./location";
import {
  DESIRED_OCCUPATIONS_CEILING,
  occupationInputListSchema,
  occupationListSchema,
} from "./occupation";
import { desiredOfficeFrequencySchema } from "./office-frequency";
import { desiredSalariesWriteSchema } from "./salary-rows";

/**
 * Preferred-conditions section merge contract — the ONE section-merge vocabulary shared by every conditions
 * writer: the `/conditions` route's `save-conditions` action and the MCP `save_conditions` tool. Both
 * surfaces accept exactly these fields, merge only the PRESENT keys into the current profile, and re-parse the
 * merged document through `candidateProfileSchema` before saving — lifted here so the two writers can never
 * drift apart.
 *
 * Semantics:
 * - an ABSENT key leaves the section untouched (never "cleared by omission");
 * - `desiredOfficeFrequency: null` / `currentSalary: null` DELETE the key (back to no preference / unset);
 * - each list is one preference list, so a present list replaces the stored one whole and never appends to it.
 */

/**
 * The conditions surface's editable fields, and nothing else. Parsed as a
 * DOCUMENT (the web action's `safeParse`) the strictObject refuses a stray
 * `basics` (or any non-conditions key) outright; spread as a raw SHAPE into
 * the MCP tool's inputSchema the SDK strips unknown keys instead (the
 * registry-wide posture) — either way a non-conditions key can never reach
 * the merge.
 */
export const conditionsFieldsSchema = z.strictObject({
  desiredOccupations: occupationListSchema(DESIRED_OCCUPATIONS_CEILING)
    .optional()
    .describe(
      "Desired-occupations replacement list: { id } references to occupation rows (a " +
        "search_occupations hit's id; name may ride along and is not stored), unique by id. Absent = keep the stored list.",
    ),
  desiredLocations: z
    .array(locationPreferenceSchema)
    .min(1)
    .optional()
    .describe("Non-empty desired-locations replacement list. Absent = keep the stored list."),
  desiredSalaries: desiredSalariesWriteSchema
    .optional()
    .describe(
      "Replace all annual salary minimums by currency. Each amount must follow that currency's increment. Omit the list to keep it.",
    ),
  desiredOfficeFrequency: desiredOfficeFrequencySchema
    .nullable()
    .optional()
    .describe(
      "Desired office frequency. null = clear back to no condition; absent = keep the " +
        "stored value.",
    ),
  desiredEmploymentTypes: desiredEmploymentTypesSchema
    .optional()
    .describe(
      "Non-empty desired-employment-types replacement list over the shared vocabulary " +
        "([] is rejected — the axis always carries at least one form). Absent = keep the " +
        "stored list.",
    ),
  currentSalary: currentSalarySchema
    .nullable()
    .optional()
    .describe("Current annual salary. null = clear back to unset; absent = keep the stored value."),
});

/**
 * The MCP `save_conditions` input twin: the same fields, with `desiredOccupations` taking the
 * input element — `{ id, name? }` or a bare `{ name }` the handler resolves into a row before the save choke
 * (which keeps {@link conditionsFieldsSchema}). The web `/conditions` action keeps the document schema: the
 * web gets its numbers from the resource route's action instead.
 */
export const conditionsFieldsInputSchema = z.strictObject({
  ...conditionsFieldsSchema.shape,
  desiredOccupations: occupationInputListSchema(DESIRED_OCCUPATIONS_CEILING)
    .optional()
    .describe(
      "Replace the list with unique occupation IDs from the occupation search, or send { name } for a new occupation. A name supplied alongside an ID is ignored. Omit the list to keep it.",
    ),
});
