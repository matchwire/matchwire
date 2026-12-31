/**
 * Interview lead time — the person's display boundary for
 * NEWLY DECIDED interview slots: a proposed slot whose `starts_at` lies
 * before `leadTimeBoundary(now, lead, timeZone)` is one the person's own
 * screen lists as out of the options while they have availability registered
 * (like a slot outside that availability; with none registered every slot is
 * shown) and the calendar hatches. A presentation predicate, never a
 * refusal: nobody's accept is stopped by it — the person's own hand and their
 * agent answer a slot through the same choke with the same meaning (product
 * canon §2, §5). The entrusted coordinator, which does not judge, answers
 * only the slots the person's own screen offers as a choice — on or after
 * this boundary AND inside the registered availability, drawn in the stored
 * time zone (`persons.time_zone ?? "UTC"`) — a selection predicate for the
 * one actor without a hand of its own, still never a refusal. The
 * predicate is ONE point in the shared package so every reader draws the same
 * instant. Registering availability is never blocked by the boundary either.
 */

import { z } from "zod";
import { addCalendarDays, zonedCalendarDate, zonedDateTimeToUtc } from "./zoned-time";

const HOUR_MS = 60 * 60 * 1000;

/** Per-unit ceilings — one magnitude, two clocks (14 days ≙ 336 hours). */
export const INTERVIEW_LEAD_TIME_MAX = { day: 14, hour: 336 } as const;

export const interviewLeadTimeUnitSchema = z
  .enum(["day", "hour"])
  .describe(
    "How the lead value counts: 'day' = calendar days in the person's time zone " +
      "(the boundary lands on a local midnight), 'hour' = rolling hours from now.",
  );
export type InterviewLeadTimeUnit = z.infer<typeof interviewLeadTimeUnitSchema>;

export const interviewLeadTimeSchema = z
  .strictObject({
    value: z
      .number()
      .int()
      .min(0)
      .describe("How many units of lead the person wants; 0 = offer up to now."),
    unit: interviewLeadTimeUnitSchema,
  })
  .refine((lead) => lead.value <= INTERVIEW_LEAD_TIME_MAX[lead.unit], {
    message: "lead time must be at most 14 days or 336 hours",
    path: ["value"],
  })
  .describe(
    "The person's interview lead-time setting: how far ahead a proposed slot must " +
      "start for their own screen to offer it as a choice while they have availability " +
      "registered (the calendar hatches the period before that). Display only — it refuses " +
      "no accept, the person's or their agent's; the entrusted coordinator answers only the " +
      "slots that screen offers (on or after the boundary, inside the availability).",
  );
export type InterviewLeadTime = z.infer<typeof interviewLeadTimeSchema>;

/** What readers apply when the person has no explicit setting. */
export const DEFAULT_INTERVIEW_LEAD_TIME: InterviewLeadTime = { value: 1, unit: "day" };

/**
 * The display boundary: the person's screen offers a proposed slot as a
 * choice iff `starts_at >= boundary`.
 *
 * - `unit: "day"` — the local midnight opening `today + value` calendar days
 *   in `timeZone` (a cutoff N days before the start counts whole
 *   local days; `value: 0` degenerates to `now`).
 * - `unit: "hour"` — `now + value` rolling hours, zone-independent.
 * - Never before `now`: the returned boundary is `max(computed, now)` — the
 *   past is always outside the options.
 */
export function leadTimeBoundary(now: Date, lead: InterviewLeadTime, timeZone: string): Date {
  let boundary: Date;
  if (lead.unit === "hour") {
    boundary = new Date(now.getTime() + lead.value * HOUR_MS);
  } else {
    const day = addCalendarDays(zonedCalendarDate(now, timeZone), lead.value);
    boundary = zonedDateTimeToUtc(day, "00:00", timeZone);
  }
  return boundary.getTime() < now.getTime() ? new Date(now.getTime()) : boundary;
}
