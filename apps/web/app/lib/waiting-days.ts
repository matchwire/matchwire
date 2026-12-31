const DAY_MS = 86_400_000;

/**
 * Decision wait = completed days. Job-room's recipient line and the decision card's quiet wait chip share this
 * derivation; zero days means today.
 */
export function waitingDaysOf(waitingSince: Date | string, now: number = Date.now()): number {
  return Math.max(0, Math.floor((now - new Date(waitingSince).getTime()) / DAY_MS));
}
