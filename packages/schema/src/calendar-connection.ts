import { z } from "zod";

/**
 * Person-scoped calendar connector providers (ADR-0169): the external calendar
 * accounts of a person, candidate or staff, whose free/busy is OVERLAID on that
 * person's calendar — display-only, never a write path into `availability_slots`.
 *
 * Deliberately a DIFFERENT axis from `importConnectorProviderSchema`
 * (ADR-0148's org-scoped import pickers): a calendar is a personal asset —
 * connections live per (person, provider, external account) with several
 * accounts per person — and the lane has no search/pick contract. Additive-only.
 */
export const calendarConnectorProviderSchema = z.enum(["google_calendar"]);
export type CalendarConnectorProvider = z.infer<typeof calendarConnectorProviderSchema>;
