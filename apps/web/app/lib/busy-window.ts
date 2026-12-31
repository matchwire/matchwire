/**
 * The calendar busy resource routes' shared window contract (ADR-0169):
 * both realms' grids ask with the same vocabulary, so the validation lives
 * in this neutral lib — the realm-gated routes
 * (`api-availability-busy`, `api-org-availability-busy`) each own their
 * session gate and only delegate the window judgement here.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** The widest window a client can ask for (desktop week = 7 days; slack for zones). */
const MAX_SPAN_MS = 14 * DAY_MS;
/** The grid's own horizon ([now−8d, now+92d] — the interview-read window's twin). */
const HORIZON_PAST_MS = 8 * DAY_MS;
const HORIZON_FUTURE_MS = 92 * DAY_MS;

export type BusyWindowResolution =
  /** Malformed, reversed, or oversized — a forged ask; the route answers a typed 400. */
  | { kind: "invalid" }
  /** Outside the horizon — degrade to nothing shown, never a refusal (the overlay is display-only). */
  | { kind: "outside" }
  | { kind: "window"; from: Date; to: Date };

function parseInstant(value: string | null): Date | null {
  if (value === null) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function resolveBusyWindow(url: URL, now: number): BusyWindowResolution {
  const from = parseInstant(url.searchParams.get("from"));
  const to = parseInstant(url.searchParams.get("to"));
  const isForgedAsk =
    from === null ||
    to === null ||
    from.getTime() >= to.getTime() ||
    to.getTime() - from.getTime() > MAX_SPAN_MS;
  if (isForgedAsk) {
    return { kind: "invalid" };
  }
  if (from.getTime() < now - HORIZON_PAST_MS || to.getTime() > now + HORIZON_FUTURE_MS) {
    return { kind: "outside" };
  }
  return { kind: "window", from, to };
}
