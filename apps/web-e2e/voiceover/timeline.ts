/**
 * The reader of the walk's records: VoiceOver's speech log lines become
 * utterances with a beginning and an end, and a run's records become one
 * line a person can read in order.
 */

/** One boundary in VoiceOver's speech log. `stop` cuts whatever is speaking. */
export type SpeechMark = { kind: "start" | "end" | "stop"; t: number };

export type Utterance = { start: number; end: number; ms: number; cut: boolean };

/** `2026-12-02 02:34:59.845072+0900` → epoch milliseconds. */
function logTime(stamp: string): number {
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\.(\d{3})\d*([+-]\d{2})(\d{2})$/.exec(
    stamp,
  );
  if (match === null) return Number.NaN;
  return Date.parse(`${match[1]}T${match[2]}.${match[3]}${match[4]}:${match[5]}`);
}

/**
 * One `log stream --style ndjson` line of the VoiceOver process. The spoken
 * text is `<private>` in this log; the speech queue's own lines say when an
 * utterance is run, completed, or stopped.
 */
export function parseSpeechLine(line: string): SpeechMark | null {
  if (!line.startsWith("{")) return null;
  const entry = JSON.parse(line) as { timestamp?: string; eventMessage?: string };
  const message = entry.eventMessage ?? "";
  const kind = message.startsWith("Run Item => Utterance")
    ? "start"
    : message.startsWith("Completed utterance")
      ? "end"
      : message === "Stop speaking"
        ? "stop"
        : null;
  if (kind === null) return null;
  const t = logTime(entry.timestamp ?? "");
  return Number.isNaN(t) ? null : { kind, t };
}

/** Pair the marks. An utterance a stop or a newer start closed was cut short. */
export function utterances(marks: readonly SpeechMark[]): Utterance[] {
  const spoken: Utterance[] = [];
  let open: number | null = null;
  const close = (t: number, cut: boolean): void => {
    if (open !== null) spoken.push({ start: open, end: t, ms: Math.round(t - open), cut });
    open = null;
  };
  for (const mark of marks) {
    if (mark.kind === "start") {
      close(mark.t, true);
      open = mark.t;
    } else {
      close(mark.t, mark.kind === "stop");
    }
  }
  return spoken;
}

/** Whether an utterance lasted as long as the measured phrase did, within 4%. */
export function lastsLike(utterance: Utterance, rulerMs: number): boolean {
  return !utterance.cut && Math.abs(utterance.ms - rulerMs) <= rulerMs * 0.04;
}

/**
 * How many times a ruler is measured. The same words last some 100ms more or
 * less from one saying to the next, as much as 4% of a short sentence, so a
 * ruler is its middle measurement: no one measurement decides a count.
 */
export const RULER_TIMES = 3;

/** The ruler's length: the middle of `RULER_TIMES` spoken measurements, else 0. */
export function rulerLength(measured: readonly number[]): number {
  if (measured.length !== RULER_TIMES || measured.some((ms) => !(ms > 0))) return 0;
  return [...measured].sort((a, b) => a - b)[Math.floor(RULER_TIMES / 2)] ?? 0;
}

/** How many times the sentence was read: the utterances as long as the ruler. */
export function readsOf(spoken: readonly Utterance[], rulerMs: number): number {
  return rulerMs > 0 ? spoken.filter((entry) => lastsLike(entry, rulerMs)).length : 0;
}

/**
 * The uncut utterance nearest the ruler's length, as its percentage off the
 * ruler: what a run that read no sentence came closest with.
 */
export function nearestOffPercent(spoken: readonly Utterance[], rulerMs: number): number | null {
  const offs = spoken
    .filter((entry) => !entry.cut)
    .map((entry) => ((entry.ms - rulerMs) / rulerMs) * 100);
  if (rulerMs <= 0 || offs.length === 0) return null;
  const nearest = offs.reduce((best, off) => (Math.abs(off) < Math.abs(best) ? off : best));
  return Math.round(nearest * 10) / 10;
}

export type TimelineEntry = { t: number; what: string };

/** Entries from every source, in order, as offsets from `origin`. */
export function timeline(origin: number, entries: readonly TimelineEntry[]): string {
  return [...entries]
    .sort((a, b) => a.t - b.t)
    .map((entry) => `${String(Math.round(entry.t - origin)).padStart(7)}ms  ${entry.what}`)
    .join("\n");
}
