import { type JobContact, jobContactSchema } from "@matchwire/schema";

/**
 * The ONE resolution of the employer's day-of contact for an interview
 * (ADR-0217): the slot's own stated contact, else the posting's contact,
 * else null. The candidate's room, the confirmation mail and the calendar
 * file all show this result and none of them spells the fallback itself.
 * Field-lenient on BOTH inputs (the deriveJobFacts posture on an untrusted
 * document): a degraded value folds down the chain, never a throw — the
 * posting is a free document and the slot column carries no CHECK.
 */
export function resolveInterviewDayOfContact(
  slotContact: JobContact | null | undefined,
  posting: unknown,
): JobContact | null {
  const own = jobContactSchema.safeParse(slotContact);
  if (own.success) return own.data;
  const stated =
    typeof posting === "object" && posting !== null
      ? (posting as { contact?: unknown }).contact
      : undefined;
  const parsed = jobContactSchema.safeParse(stated);
  return parsed.success ? parsed.data : null;
}
