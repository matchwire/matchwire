import { z } from "zod";

export const startSchema = z.object({
  startId: z.string().min(1),
  unit: z.string().min(1),
  kind: z.enum(["bug", "harness"]),
  scopes: z.array(z.string().min(1)).min(1),
  startedAt: z.iso.datetime({ offset: true }),
  localDate: z.iso.date(),
  timeZone: z.string().min(1),
});
const inputSchema = z.object({
  starts: z.array(startSchema),
  historyComplete: z.boolean(),
  now: z.number().finite(),
  timeZone: z.string().min(1),
  remaining: z.number().int().nonnegative(),
  unresolvedOwnedWork: z.boolean(),
});

/** Observations from one retained operation; the native reader owns completeness. */
export type QualitySweepStart = z.infer<typeof startSchema>;
export type QualitySweepBudgetInput = z.infer<typeof inputSchema>;
export type QualitySweepAllowance =
  | { status: "ready"; remaining: number; localDate: string; timeZone: string }
  | { status: "pending"; reason: string };

function localDate(instant: number, timeZone: string): string {
  if (timeZone.startsWith("+") || timeZone.startsWith("-")) throw new Error("IANA zone required");
  // Intl owns IANA calendar/DST boundaries; elapsed 24 hours is not a local day.
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const part = (type: string) => parts.find((p) => p.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/**
 * The calendar rule alone. It trusts its input, so callers outside this package use
 * `readQualitySweepAllowance`, which reads ownership and history from GitHub.
 */
export function qualitySweepAllowance(input: QualitySweepBudgetInput): QualitySweepAllowance {
  const pending = (reason: string): QualitySweepAllowance => ({ status: "pending", reason });
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return pending("invalid input");
  const { starts, historyComplete, now, remaining, unresolvedOwnedWork } = parsed.data;
  if (!historyComplete) return pending("incomplete history");
  if (unresolvedOwnedWork) return pending("owned work unresolved");
  try {
    let timeZone = parsed.data.timeZone;
    localDate(now, timeZone); // Validate even a requested zone whose activation is deferred.
    const unique = new Map<string, QualitySweepStart>();
    for (const start of starts) {
      const instant = Date.parse(start.startedAt);
      if (instant > now || localDate(instant, start.timeZone) !== start.localDate) {
        return pending("invalid start date");
      }
      const normalized = { ...start, scopes: [...new Set(start.scopes)].sort() };
      const previous = unique.get(start.startId);
      if (previous && JSON.stringify(previous) !== JSON.stringify(normalized)) {
        return pending("conflicting start identity");
      }
      unique.set(start.startId, normalized);
    }
    const ordered = [...unique.values()].sort(
      (a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt),
    );
    const latest = ordered[0];
    if (latest) {
      for (const start of ordered) {
        if (Date.parse(start.startedAt) !== Date.parse(latest.startedAt)) break;
        if (start.timeZone !== latest.timeZone || start.localDate !== latest.localDate) {
          return pending("ambiguous latest day");
        }
      }
      if (localDate(now, latest.timeZone) === latest.localDate) timeZone = latest.timeZone;
    }
    const day = localDate(now, timeZone);
    const used = ordered.filter(
      (start) => localDate(Date.parse(start.startedAt), timeZone) === day,
    ).length;
    return {
      status: "ready",
      remaining: Math.min(remaining, Math.max(0, 2 - used)),
      localDate: day,
      timeZone,
    };
  } catch {
    return pending("invalid calendar or instant");
  }
}
