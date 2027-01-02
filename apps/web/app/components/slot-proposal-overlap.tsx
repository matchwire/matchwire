import type { CandidateAvailabilityFit, SlotProposalOutput } from "@matchwire/schema";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useFetcher } from "react-router";
import type { ReadFailed } from "../lib/transport-failure";
import { useKeptRead } from "../lib/use-kept-read";
import {
  formatSlotLabel,
  formatZonedTime,
  zonedCalendarDate,
  zonedDateTimeToUtc,
} from "../lib/zoned-time";
import { Button } from "./ui/button";

/**
 * The company's propose form's two additions (D-139), shared by the
 * chat's slot section and the candidacy room: the overlap of the candidate's
 * registered hours and all interviewers' hours, less confirmed interviews, shown as
 * pressable times above the date/start/end fields, and the per-slot word
 * under them when a time falls outside those hours or conflicts with a booking. Both are
 * facts beside the fields, never a filter: the fields stay free and the
 * submit stays live (answering is the candidate's).
 *
 * The word is a read of its own, and a read can be cut off before the
 * server's answer (design README §8, D-295). The page and what was typed
 * stay; the note's place says the word could not be checked, because a place
 * that only speaks for "outside" reads as "not outside" when it is empty.
 */

/** The three field values the form keeps in step with its uncontrolled inputs. */
export interface SlotFields {
  date: string;
  start: string;
  end: string;
}

/** Read all three native values together before checking availability. */
export function useProposalFields() {
  const [fields, setFields] = useState<SlotFields>({ date: "", start: "", end: "" });
  const dateRef = useRef<HTMLInputElement>(null);
  const startRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const date = dateRef.current?.value ?? "";
    const start = startRef.current?.value ?? "";
    const end = endRef.current?.value ?? "";
    if (date || start || end) setFields({ date, start, end });
  }, []);
  function pickOverlap(picked: SlotFields) {
    if (dateRef.current) dateRef.current.value = picked.date;
    if (startRef.current) startRef.current.value = picked.start;
    if (endRef.current) endRef.current.value = picked.end;
    setFields(picked);
  }
  return { fields, setFields, dateRef, startRef, endRef, pickOverlap };
}

/**
 * The pressed overlap as the three field values, in the display zone. An
 * overlap ending at the next day's midnight would read as "00:00" and be
 * refused as an end before its start, so the end field stays empty (it is
 * optional — an open-ended slot) whenever the end falls on another day.
 */
function slotFieldsOf(
  interval: { startsAt: string; endsAt: string },
  timeZone: string,
): SlotFields {
  const startsAt = new Date(interval.startsAt);
  const endsAt = new Date(interval.endsAt);
  const date = zonedCalendarDate(startsAt, timeZone);
  return {
    date,
    start: formatZonedTime(startsAt, timeZone),
    end: zonedCalendarDate(endsAt, timeZone) === date ? formatZonedTime(endsAt, timeZone) : "",
  };
}

export function SlotOverlapList({
  slotProposal,
  timeZone,
  locale,
  separator,
  heading,
  note,
  testIdPrefix,
  onPick,
}: {
  slotProposal: SlotProposalOutput | null | undefined;
  timeZone: string;
  locale: string;
  separator: string;
  heading: string;
  /** The one-line origin note — the caller renders the basis (interviewer names, or "your own"). */
  note: string;
  testIdPrefix: string;
  onPick: (fields: SlotFields) => void;
}) {
  // No basis or no overlap: nothing to offer first, and no empty-state — the
  // fields below are the ordinary way.
  const hasNothingToOffer =
    slotProposal == null || slotProposal.basis === null || slotProposal.overlap.length === 0;
  if (hasNothingToOffer) {
    return null;
  }
  return (
    <div className="flex w-full flex-col gap-2" data-testid={`${testIdPrefix}overlap`}>
      <p className="m-0 text-fg-muted text-meta">{heading}</p>
      <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
        {slotProposal.overlap.map((interval, index) => (
          <li key={interval.startsAt}>
            <Button
              type="button"
              size="sm"
              // As wide as its label in a wrapping row: the label folds inside a narrow form.
              className="wrap-anywhere"
              data-testid={`${testIdPrefix}overlap-${index}`}
              onClick={() => onPick(slotFieldsOf(interval, timeZone))}
            >
              {formatSlotLabel(
                new Date(interval.startsAt),
                new Date(interval.endsAt),
                timeZone,
                locale,
                separator,
              )}
            </Button>
          </li>
        ))}
      </ul>
      <p className="m-0 text-fg-faint text-sub">{note}</p>
    </div>
  );
}

/** How long the fields rest before the fit is asked — a person typing, not every keystroke. */
const SLOT_FIT_DEBOUNCE_MS = 300;

/** What the note's place shows for the typed interval; `null` is an empty place. */
export type SlotFitFace = { kind: "outside"; slot: string } | { kind: "unchecked" } | null;

interface FitAnswer {
  fit: CandidateAvailabilityFit;
}

/** The typed interval as two instants, or `null` while there is none to ask about. */
function typedInterval(
  { date, start, end }: SlotFields,
  timeZone: string,
): { startsAt: Date; endsAt: Date | null } | null {
  if (date === "" || start === "") return null;
  const startsAt = zonedDateTimeToUtc(date, start, timeZone);
  const endsAt = end ? zonedDateTimeToUtc(date, end, timeZone) : null;
  if (Number.isNaN(startsAt.getTime()) || (endsAt !== null && !(endsAt > startsAt))) return null;
  return { startsAt, endsAt };
}

/**
 * Ask `/org/slot-fit` for the typed interval once the date and start
 * have settled, and answer what the note's place shows for it. The record
 * key names the form's record, never a person.
 *
 * Each typed interval is its own read (`useKeptRead`), so an answer is only
 * ever drawn for the interval it answered:
 *
 * - "outside" arrived — the interval's label, through every later re-read of
 *   it, a failed one included: the last successful warning stays until a new answer arrives;
 * - the read failed and nothing ever arrived for this interval — `unchecked`;
 * - clearing the end drops the old note and checks the start on its own;
 * - another valid time's answer is on its way — an `unchecked` face stays (the
 *   sentence names no interval, so it is still true and is not said again),
 *   an "outside" face leaves with the interval it named.
 *
 * The face is decided by what arrived, never by whether a read is under way:
 * an answer can be read a draw before its read is over.
 */
export function useSlotFitNote(input: {
  record: { candidacyId: string } | { threadId: string };
  fields: SlotFields;
  timeZone: string;
  locale: string;
  separator: string;
}): SlotFitFace {
  const { date, start, end } = input.fields;
  const { timeZone } = input;
  const recordKey =
    "candidacyId" in input.record
      ? `candidacyId=${input.record.candidacyId}`
      : `threadId=${input.record.threadId}`;
  const typed = typedInterval({ date, start, end }, timeZone);
  const route = `/org/slot-fit?${recordKey}`;
  const href =
    typed === null
      ? null
      : `${route}&startsAt=${encodeURIComponent(typed.startsAt.toISOString())}${typed.endsAt ? `&endsAt=${encodeURIComponent(typed.endsAt.toISOString())}` : ""}`;
  // One read per interval: another interval is another read, and keeps nothing of the last.
  const readKey = href ?? route;
  const fetcher = useFetcher<FitAnswer | ReadFailed>({ key: readKey });

  /** The interval the fields have rested on; it alone is asked about. */
  const [rested, setRested] = useState<string | null>(null);
  useEffect(() => {
    if (href === null) return;
    const timer = setTimeout(() => setRested(href), SLOT_FIT_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      setRested(null);
    };
  }, [href]);
  const open = href !== null && rested === href;
  const kept = useKeptRead<FitAnswer>(fetcher, {
    readKey,
    open,
    read: open ? () => void fetcher.load(href) : null,
    // The place has no hand: nothing is pressed, and the focus stays where it is.
    onReadAgain: () => {},
  });

  const arrived = typed === null ? undefined : kept.data;
  const settled =
    typed === null
      ? "empty"
      : arrived !== undefined
        ? "answered"
        : kept.failure !== null
          ? "unchecked"
          : null;
  const [uncheckedFor, setUncheckedFor] = useState<"range" | "start" | null>(null);
  const clearedEnd = uncheckedFor === "range" && end === "";
  const unchecked =
    settled === null ? uncheckedFor !== null && !clearedEnd : settled === "unchecked";
  const next = unchecked ? (end === "" ? "start" : "range") : null;
  if (next !== uncheckedFor) setUncheckedFor(next);

  if (typed !== null && arrived?.fit === "outside") {
    return {
      kind: "outside",
      slot: formatSlotLabel(typed.startsAt, typed.endsAt, timeZone, input.locale, input.separator),
    };
  }
  return unchecked ? { kind: "unchecked" } : null;
}

/**
 * The note's place under the three fields: the sentence the caller's catalog
 * gives the face, in the note's quiet type, and the same sentence in a
 * standing `role="status"` region so it is announced when it appears and not
 * again while it stays. The drawn paragraph is hidden from assistive
 * technology — one sentence, said once. An empty place draws nothing and
 * takes no room.
 */
export function SlotFitNote({
  face,
  outside,
  unchecked,
  testId,
}: {
  face: SlotFitFace;
  /** The catalog's sentence for a time someone may be unable to attend. */
  outside: (slot: string) => string;
  /** The catalog's sentence for a word that could not be checked. */
  unchecked: string;
  testId: string;
}) {
  const sentence = face === null ? "" : face.kind === "outside" ? outside(face.slot) : unchecked;
  return (
    <>
      <span role="status" className="sr-only" data-testid={`${testId}-status`}>
        {sentence}
      </span>
      {face === null ? null : (
        <p
          aria-hidden="true"
          className="w-full text-fg-muted text-sub"
          data-testid={testId}
          data-face={face.kind}
        >
          {sentence}
        </p>
      )}
    </>
  );
}
