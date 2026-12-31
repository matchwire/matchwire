import {
  DEFAULT_INTERVIEW_LEAD_TIME,
  INTERVIEW_LEAD_TIME_MAX,
  type InterviewLeadTime,
  type InterviewLeadTimeUnit,
  availabilityOccurrences,
  weekdayDatesInWindow,
  leadTimeBoundary,
} from "@matchwire/schema";
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { flushSync } from "react-dom";
import { Link } from "react-router";
import {
  addCalendarDays,
  calendarDayDiff,
  calendarWeekday,
  formatSlotLabel,
  formatZonedDateRange,
  narrowWeekdayLabels,
  weekStartOf,
  zonedCalendarDate,
  zonedDateTimeToUtc,
  zonedMinutesOfDay,
} from "../lib/zoned-time";
import type { CalendarBusyRead } from "../lib/use-calendar-busy-read";
import { Button } from "./ui/button";
import { useKeptHand } from "./ui/kept-hand";
import { Input } from "./ui/input";
import { Select } from "./ui/select";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "./ui/cn";
import { LAYER } from "./ui/layers";
import { inputMethodUsedKey } from "./ui/overlay-escape";
import { toast } from "./ui/toast";

/**
 * The /calendar week calendar — a
 * route-local, client-only composition: the route renders it after hydration
 * over the no-JS fallback form. Slot writes ride the route's one fetcher
 * rail via `submitPayload`; every instant is INTERPRETED here (wall-clock
 * approximation on DST days) but always COMPUTED server-side from
 * {date, time, zone} — the client never posts an instant.
 *
 * Amber appears here for exactly one §9-permitted context: the person's own
 * pending decision made visible (the proposed-interview block), always with
 * its text label. design:check's AMBER_ALLOWLIST names this file.
 */

const PX_PER_MIN = 0.75;
const MIN_BLOCK_HEIGHT_PX = 14;
const BUSY_LABEL_MIN_DURATION_MIN = 45;
const DAY_MIN = 24 * 60;
const MINUTE_MS = 60_000;
const SNAP_STEP_MIN = 15;
const MIN_SLOT_DURATION_MIN = 15;
// The axis is the full day — no window, so no invisible block can exist;
// the scroll viewport decides what is on screen at a time.
const gridStart = 0;
const gridEnd = DAY_MIN;
const gridHeight = (gridEnd - gridStart) * PX_PER_MIN;
// The viewport opens with 9:00 at its top edge — early-morning interviews
// are ordinary; everything earlier/later stays one scroll away.
const DEFAULT_SCROLL_MIN = 9 * 60;

/**
 * The window-step toolbar's narrow face (D-234 (3)), shared with the
 * employer's team table (`org-calendar.tsx`). A step never breaks its word or
 * shrinks; the range never shrinks below its `w-availability-range`
 * reservation (so the ‹ › stay still as the week changes). From `sm` up the
 * range wraps INSIDE that box when its text is longer (an en month-crossing
 * week runs past 200px) instead of spilling under the next step. Below `sm`
 * the three cannot share one line, so the range takes the first line whole —
 * wide enough for every locale's range on one line — and the steps sit
 * together below it. DOM and focus order stay previous, range, next.
 */
export const TOOLBAR_STEP_CLASSES = "shrink-0 whitespace-nowrap";
export const TOOLBAR_RANGE_CLASSES =
  "inline-block w-availability-range shrink-0 font-semibold text-title max-sm:order-first max-sm:basis-full";
/** Show the navigation limit of 12 weeks beyond this week (spec Design notes). */
const HORIZON_DAYS = 12 * 7;
const MAX_UNTIL_DAYS = 84;
const DEFAULT_UNTIL_DAYS = 28;
const DEFAULT_SLOT_DURATION_MIN = 60;
/** Monday-first grid order over JS weekday indices (0 = Sunday … 6 = Saturday). */
const MONDAY_FIRST = [1, 2, 3, 4, 5, 6, 0];

export interface CalendarSlot {
  id: string;
  startsAt: Date;
  endsAt: Date;
}

export interface CalendarInterview {
  id: string;
  startsAt: Date;
  endsAt: Date | null;
  status: "proposed" | "confirmed";
  /**
   * Staff can see the job and candidate in the interview heading. Without a
   * label, the band and popover show the interview status, confirmed or proposed.
   */
  label?: string;
  /**
   * What a narrow block draws in place of `label` (D-318): the few words that
   * tell this interview from the next one — the staff calendars pass the
   * candidate's name. The popover and the spoken name keep `label`. Absent or
   * empty = a narrow block draws the lines of `label` it holds whole. Read
   * only beside a `label`: the default name carries its own state word.
   */
  shortLabel?: string;
  /**
   * The popover's one door (D-139): the room with the company on
   * the candidate's calendar (the engagement page, or the chat on the agreed
   * terms). Absent or null = no door; the popover never carries a hand.
   */
  roomHref?: string | null;
}

interface Draft {
  /** Anchor calendar day (YYYY-MM-DD) in the display zone. */
  date: string;
  startMin: number;
  endMin: number;
  /** "drag" = rubber-banding; "card" = the registration card is open. */
  phase: "drag" | "card";
  repeating: boolean;
  /** JS weekday indices; always contains the anchor's weekday. */
  days: number[];
  /** YYYY-MM-DD, inclusive. */
  until: string;
}

type PopoverState =
  | { kind: "slot"; slot: CalendarSlot }
  | { kind: "interview"; interview: CalendarInterview }
  | { kind: "lead"; colIndex?: number };

const pad2 = (n: number) => String(n).padStart(2, "0");
const minutesToTime = (min: number) => `${pad2(Math.floor(min / 60))}:${pad2(min % 60)}`;
const snap15 = (min: number) => Math.round(min / SNAP_STEP_MIN) * SNAP_STEP_MIN;
/** The hour ruler's type, shared by the drawn labels and the copy that sizes their column. */
const RULER_TEXT = "text-legend tabular-nums";

/**
 * What a narrow block's text wears (D-318) — a block whose inside is narrower
 * than `--container-slot-stack`. The text takes the whole width inside the
 * border, giving up the block's side padding, and sits in the middle of it:
 * at 320 a time is as wide as the padded room, so the padding is what broke
 * it in two. A wider block reads none of this.
 */
const NARROW_BLOCK_TEXT = "@max-slot-stack:-mx-1.5 @max-slot-stack:text-center";
/** The same for a box that carries the side padding itself: it drops it. */
const NARROW_PLACED_TEXT = "@max-slot-stack:px-0 @max-slot-stack:text-center";

/**
 * A slot's two times. In a narrow block — where “12:00” plus the separator would not fit on a
 * line once a reader widens letter spacing — they stack, the start over the
 * end, with no separator between: the row order and the block's own edges on the
 * time axis say which is which. A time never breaks inside itself. The text
 * in the document is the same either way.
 */
function TimeRange({
  startMin,
  endMin,
  separator,
}: {
  separator: string;
  startMin: number;
  endMin: number;
}) {
  return (
    <>
      <span className="whitespace-nowrap @max-slot-stack:block">{minutesToTime(startMin)}</span>
      <span className="@max-slot-stack:hidden">{separator}</span>
      <span className="whitespace-nowrap @max-slot-stack:block">{minutesToTime(endMin)}</span>
    </>
  );
}

/**
 * The times of a block that draws them in its own box: only the lines the
 * block's height holds whole, the start first. A block too low for one line
 * draws none; its edges on the time axis and its spoken label still say both
 * times. A slot under an interview places its times by its own rule instead.
 */
function WholeLineTimes({
  separator,
  startMin,
  endMin,
  held = false,
}: {
  separator: string;
  startMin: number;
  endMin: number;
  /** The box around this one wears the narrow block's words. */
  held?: boolean;
}) {
  return (
    <span className={cn("slot-whole-lines", held ? undefined : NARROW_BLOCK_TEXT)}>
      <TimeRange separator={separator} startMin={startMin} endMin={endMin} />
    </span>
  );
}

/** Sub-pixel slack when a name's height is read against the room it has. */
const NAME_FIT_SLACK_PX = 0.5;

/**
 * An interview block's name: only the lines the block's height holds whole,
 * from the top, wrapping inside the block. With a short name, a block draws
 * that instead of a full name it cannot hold whole (D-323) — and a narrow
 * block always does, across its whole inside like a slot's times (D-318).
 * Both names stay in the document, and the popover and the spoken name say
 * the full one at every width. A name without a short form is one run of
 * text and nothing reads it.
 */
function InterviewName({
  label,
  shortLabel,
  held = false,
}: {
  label: string;
  shortLabel?: string;
  /** The box around this one wears the narrow block's words. */
  held?: boolean;
}) {
  if (shortLabel === undefined) return <span className="slot-whole-lines">{label}</span>;
  return <FittedInterviewName label={label} shortLabel={shortLabel} held={held} />;
}

/**
 * The name with a short form. Whether the full name fits is read from a copy
 * of it, never from what is drawn: the copy is laid out unseen at the name
 * box's width, inside a box as high as the whole lines the block holds — the
 * same `round()` the drawn name's `max-height` is. Neither box changes with
 * the name being drawn, so the reading cannot answer itself and swing. The
 * copy is generated content from an attribute (`slot-name-copy`): the
 * document gains no text, nothing to press and nothing to scroll (its box
 * cuts it both ways).
 *
 * The reading runs before the first paint and again when either box changes
 * size — the grid's width, the day count, the locale, a reader's own letter
 * and line spacing, a late font — and a change is committed inside the
 * observer's turn, before the frame is painted. A narrow block lays the copy
 * out not at all (height 0): the container query alone picks its short name.
 * A browser without `round()` or `lh` gives the room no height of its own, so
 * it is as high as the copy and the full name is drawn as before.
 */
function FittedInterviewName({
  label,
  shortLabel,
  held,
}: {
  label: string;
  shortLabel: string;
  held: boolean;
}) {
  const roomRef = useRef<HTMLSpanElement>(null);
  const copyRef = useRef<HTMLSpanElement>(null);
  const [fits, setFits] = useState(true);
  useLayoutEffect(() => {
    const room = roomRef.current;
    const copy = copyRef.current;
    if (room === null || copy === null) return;
    const read = () => {
      const roomHeight = room.getBoundingClientRect().height;
      return (
        roomHeight === 0 || copy.getBoundingClientRect().height <= roomHeight + NAME_FIT_SLACK_PX
      );
    };
    setFits(read());
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      flushSync(() => setFits(read()));
    });
    observer.observe(room);
    observer.observe(copy);
    return () => observer.disconnect();
  }, []);
  return (
    <span className={cn("slot-whole-lines relative", held ? undefined : NARROW_BLOCK_TEXT)}>
      <span className={fits ? "@max-slot-stack:hidden" : "hidden"}>{label}</span>
      <span className={fits ? "hidden @max-slot-stack:inline" : undefined}>{shortLabel}</span>
      <span
        ref={roomRef}
        aria-hidden="true"
        className="slot-whole-lines-room pointer-events-none invisible absolute inset-x-0 top-0 overflow-hidden @max-slot-stack:hidden"
        data-name-room=""
      >
        <span ref={copyRef} className="slot-name-copy" data-name={label} />
      </span>
    </span>
  );
}

/**
 * The ground of a proposed-interview block: the amber tint over the surface,
 * so what the block lies on — a slot's times, the lead hatch — does not show
 * through. On the bare surface it is the colour the tint alone draws.
 */
const PROPOSED_FACE =
  "border border-amber bg-surface bg-linear-to-b from-amber-tint to-amber-tint text-fg";

/** The border a slot block draws, which its content box starts inside. */
const SLOT_BORDER_PX = 1;

/** The drawn box of a block along its column, in px from the column's top. */
function drawnExtent(seg: { startMin: number; endMin: number }): { top: number; bottom: number } {
  const top = (Math.max(seg.startMin, gridStart) - gridStart) * PX_PER_MIN;
  const height = Math.max(
    (Math.min(seg.endMin, gridEnd) - Math.max(seg.startMin, gridStart)) * PX_PER_MIN,
    MIN_BLOCK_HEIGHT_PX,
  );
  return { top, bottom: top + height };
}

/**
 * Where a slot draws its times when interviews lie over it: the longest
 * stretch of the slot no interview covers, the upper one on a tie — or
 * nowhere when every part is covered. `undefined` means nothing lies over
 * the slot, and the slot draws its times as it always has.
 */
function uncoveredStretch(
  slot: { top: number; bottom: number },
  over: { top: number; bottom: number }[],
): { top: number; bottom: number } | null | undefined {
  const covering = over
    .filter((box) => box.top < slot.bottom && slot.top < box.bottom)
    .sort((a, b) => a.top - b.top);
  if (covering.length === 0) return undefined;
  let best: { top: number; bottom: number } | null = null;
  let cursor = slot.top;
  for (const box of [...covering, { top: slot.bottom, bottom: slot.bottom }]) {
    if (box.top - cursor > (best === null ? 0 : best.bottom - best.top)) {
      best = { top: cursor, bottom: box.top };
    }
    cursor = Math.max(cursor, box.bottom);
  }
  return best;
}

const TIME_PATTERN = /^\d{2}:\d{2}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function subscribeNarrow(onChange: () => void): () => void {
  const mq = window.matchMedia("(max-width: 719px)");
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

/** <720px = the 3-day + bottom-sheet arm (spec R12). Client-only component, so the server snapshot never renders. */
function useNarrowViewport(): boolean {
  return useSyncExternalStore(
    subscribeNarrow,
    () => window.matchMedia("(max-width: 719px)").matches,
    () => false,
  );
}

/** A per-minute clock for the now-line and the hatch — display only. */
function useMinuteNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

function isColumnUnderClientX(rect: DOMRect, clientX: number) {
  return rect.width > 0 && clientX >= rect.left && clientX < rect.right;
}

/**
 * The window a calendar opens on, as days from this week's Monday. An
 * anchored window opens on the day before the anchor; an unanchored 3-day
 * grid opens on today, so no-one opens on three days already past (D-450);
 * an unanchored 7-day grid opens on this week's Monday.
 */
function initialVisStart(anchorDate: string | undefined, timeZone: string, narrow: boolean) {
  const now = new Date();
  const mondayDate = zonedCalendarDate(weekStartOf(now, timeZone), timeZone);
  if (anchorDate !== undefined) return calendarDayDiff(mondayDate, anchorDate) - 1;
  return narrow ? calendarDayDiff(mondayDate, zonedCalendarDate(now, timeZone)) : 0;
}

function revealPopover(wrap: HTMLDivElement, top: number, pop: HTMLDivElement) {
  const viewBottom = wrap.scrollTop + wrap.clientHeight;
  if (top < wrap.scrollTop) {
    wrap.scrollTop = Math.max(0, top - 8);
  } else if (top + pop.offsetHeight > viewBottom) {
    wrap.scrollTop = top + pop.offsetHeight - wrap.clientHeight + 8;
  }
}

export function AvailabilityCalendar({
  slots,
  interviews,
  timeZone,
  locale,
  leadTime,
  busy,
  submitPayload,
  calendarStatus = "none",
  calendarOverlaid = calendarStatus === "connected",
  settingsConnectionsHref = "",
  busyIntervals = [],
  onVisibleRangeChange,
  calendarRead,
  leadSurface = true,
  proposedLegend = true,
  toolbarExtra,
  visStart: visStartProp,
  onVisStartChange,
  visibleDays,
  anchorDate,
  readOnly = false,
  highlight = [],
}: {
  slots: CalendarSlot[];
  interviews: CalendarInterview[];
  timeZone: string;
  locale: string;
  leadTime: InterviewLeadTime | null;
  /** Save-in-flight flag (the fetcher rail) — NOT calendar busy. */
  busy: boolean;
  submitPayload: (formData: FormData) => boolean;
  /**
   * External calendar in the toolbar (ADR-0169). Hide the status, invite connection,
   * show events, report a failed read for the visible week (D-295) or flag an expired
   * connection (D-445).
   */
  calendarStatus?: "none" | "unconnected" | "connected" | "readFailed" | "expired";
  /** Include external events in the legend. Defaults to true when connected. */
  calendarOverlaid?: boolean;
  /** Open the connections tab in Settings over the current URL. */
  settingsConnectionsHref?: string;
  /** Google free/busy union for display-only bands — never an input to anything. */
  busyIntervals?: { start: Date; end: Date }[];
  /** Reports the visible window (UTC instants) so the route can pull busy per view. */
  onVisibleRangeChange?: (range: { from: string; to: string }) => void;
  /** The visible week's read of the external events: what `readFailed` speaks for, and its hand. */
  calendarRead?: CalendarBusyRead;
  /** Staff calendars still shade elapsed time. Minimum notice applies only to candidates. */
  leadSurface?: boolean;
  /**
   * False drops the proposed-interview legend entry — for a surface where a
   * proposed band can never appear (the staff calendar shows confirmed
   * interviews only, and its mock is amber-free). Default = shown.
   */
  proposedLegend?: boolean;
  /** Extra controls after week navigation, such as the personal or team view. */
  toolbarExtra?: ReactNode;
  /**
   * Controlled visible-window offset (days from this week's Monday). The
   * staff calendar lifts it so its team view shares one week state with the
   * grid; omitted = the calendar keeps its own state.
   */
  visStart?: number;
  onVisStartChange?: (visStart: number) => void;
  /**
   * A fixed column count (the decision panel's 3-day grid).
   * Omitted = the viewport decides (7, or 3 below 720px).
   */
  visibleDays?: 3 | 7;
  /**
   * The calendar date (`YYYY-MM-DD` in `timeZone`) the initial window
   * centers on — the day before, the day, the day after. Omitted = the page
   * calendars: the 3-day grid opens on today, the 7-day grid on this week's
   * Monday.
   */
  anchorDate?: string;
  /**
   * Display only — the panel reads the calendar, the page edits it. No
   * quick-add on the columns and no Add availability button under the grid;
   * slot and interview blocks are not buttons but text a reader passes
   * through (the kind, the date and the time), so nothing opens a popover
   * and Tab stops on the scroll region alone. Pass it with
   * `leadSurface={false}` because read-only mode alone leaves the minimum notice
   * setting accessible.
   */
  readOnly?: boolean;
  /**
   * Intervals to outline with the wire frame (the candidate-agreed slots
   * under decision) — drawn over every band, never an input.
   */
  highlight?: { id: string; start: Date; end: Date | null }[];
}) {
  const { t } = useTranslation("availability");
  const separator = t("profile:editor.period.rangeSeparator");
  const narrowViewport = useNarrowViewport();
  const narrow = visibleDays === undefined ? narrowViewport : visibleDays === 3;
  const now = useMinuteNow();

  // Update minimum notice optimistically. Revalidation restores the loader value after
  // the shared fetcher submits.
  const [lead, setLead] = useState<InterviewLeadTime>(leadTime ?? DEFAULT_INTERVIEW_LEAD_TIME);
  useEffect(() => {
    setLead(leadTime ?? DEFAULT_INTERVIEW_LEAD_TIME);
  }, [leadTime]);

  // Controlled-or-internal window offset: the internal state always tracks
  // so dropping the controlled prop never jumps the view. An anchored
  // window opens on D-1 even when D is this week's Monday — the anchored
  // 3-day read is allowed one day before the week start, the unanchored
  // grid is not (`minVisStart` below).
  const [internalVisStart, setInternalVisStart] = useState(() =>
    initialVisStart(anchorDate, timeZone, narrow),
  );
  const visStart = visStartProp ?? internalVisStart;
  const setVisStart = useCallback(
    (next: number) => {
      onVisStartChange?.(next);
      setInternalVisStart(next);
    },
    [onVisStartChange],
  );
  const [draft, setDraft] = useState<Draft | null>(null);
  const [popover, setPopover] = useState<PopoverState | null>(null);
  // Drag-move / edge-resize of an EXISTING slot: the gesture state
  // lives in a ref (per-move churn), the ghost in state (rendered).
  const moveRef = useRef<{
    slot: CalendarSlot;
    mode: "move" | "resize-start" | "resize-end";
    grabOffsetMin: number;
    durationMin: number;
    startMin: number;
    endMin: number;
    colIndex: number;
    moved: boolean;
    /** The live target — the ref is the truth (state is display only: a fast move+up lands in ONE React batch). */
    target: { date: string; startMin: number; endMin: number } | null;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const [moveDraft, setMoveDraft] = useState<{
    slotId: string;
    date: string;
    startMin: number;
    endMin: number;
  } | null>(null);

  const visDays = narrow ? 3 : 7;
  const mondayDate = zonedCalendarDate(weekStartOf(now, timeZone), timeZone);
  const todayDate = zonedCalendarDate(now, timeZone);
  /**
   * The earliest window offset: this week's Monday, or one day before it
   * when an anchor sits ON that Monday (the anchored read's D-1 column).
   */
  const minVisStart =
    anchorDate === undefined ? 0 : Math.min(0, calendarDayDiff(mondayDate, anchorDate) - 1);

  // A 3-day page grid widened to 7 days (a turned device, a wider window)
  // draws the week CONTAINING its window, as the 7-day steps do (D-450),
  // before the frame is painted. Narrowing keeps the window where it is.
  const wasNarrowRef = useRef(narrow);
  useLayoutEffect(() => {
    const widened = wasNarrowRef.current && !narrow;
    wasNarrowRef.current = narrow;
    if (!widened || anchorDate !== undefined) return;
    const weekAligned = Math.floor(visStart / 7) * 7;
    if (weekAligned !== visStart) setVisStart(weekAligned);
  }, [narrow, anchorDate, visStart, setVisStart]);

  const columns = useMemo(
    () =>
      Array.from({ length: visDays }, (_, i) => {
        const date = addCalendarDays(mondayDate, visStart + i);
        return { date, midnight: zonedDateTimeToUtc(date, "00:00", timeZone) };
      }),
    [mondayDate, visStart, visDays, timeZone],
  );

  // Per-column block segments (a midnight-crossing merged slot renders one
  // segment per day — wall-clock approximation, instants stay the truth).
  const segments = useMemo(() => {
    const out: {
      key: string;
      colIndex: number;
      kind: "slot" | "confirmed" | "proposed";
      startMin: number;
      endMin: number;
      slot?: CalendarSlot;
      interview?: CalendarInterview;
    }[] = [];
    columns.forEach((col, colIndex) => {
      const dayStart = col.midnight.getTime();
      const dayEnd = dayStart + DAY_MIN * MINUTE_MS;
      for (const slot of slots) {
        const from = Math.max(slot.startsAt.getTime(), dayStart);
        const to = Math.min(slot.endsAt.getTime(), dayEnd);
        if (to <= from) continue;
        out.push({
          key: `slot-${slot.id}-${colIndex}`,
          colIndex,
          kind: "slot",
          startMin: Math.round((from - dayStart) / MINUTE_MS),
          endMin: Math.round((to - dayStart) / MINUTE_MS),
          slot,
        });
      }
      for (const interview of interviews) {
        const endInstant = interview.endsAt?.getTime() ?? interview.startsAt.getTime() + 3_600_000;
        const from = Math.max(interview.startsAt.getTime(), dayStart);
        const to = Math.min(endInstant, dayEnd);
        if (to <= from) continue;
        out.push({
          key: `interview-${interview.id}-${colIndex}`,
          colIndex,
          kind: interview.status === "confirmed" ? "confirmed" : "proposed",
          startMin: Math.round((from - dayStart) / MINUTE_MS),
          endMin: Math.round((to - dayStart) / MINUTE_MS),
          interview,
        });
      }
    });
    return out;
  }, [columns, slots, interviews]);

  // The visible window, reported upward for the on-demand busy pull. Busy is
  // display-only, so the report is fire-and-forget and never gates rendering.
  useEffect(() => {
    if (onVisibleRangeChange === undefined) return;
    const first = columns[0]?.midnight;
    const last = columns[columns.length - 1]?.midnight;
    if (first === undefined || last === undefined) return;
    onVisibleRangeChange({
      from: first.toISOString(),
      to: new Date(last.getTime() + DAY_MIN * MINUTE_MS).toISOString(),
    });
  }, [columns, onVisibleRangeChange]);

  // The status seat's hand (D-295). `pressedCalendarFailure` is the failed
  // answer the hand was pressed over, until another answer takes its place.
  const calendarFailure = calendarRead?.failure ?? null;
  const calendarReading = calendarRead?.reading === true;
  const calendarWholeFocus = calendarRead?.wholeFocus;
  const [pressedCalendarFailure, setPressedCalendarFailure] = useState<object | null>(null);
  // The press stands until an answer takes the pressed failure's place. A
  // week walked to meanwhile has no answer yet (the seat still says the
  // sentence, with no failure to speak for): the sentence stays out of the
  // announcement until that week answers, so it is not said for the walk.
  // Nor is it answered while the read is still on its way: a fetcher's
  // answer can be read the moment it arrives, while its state follows in a
  // transition, so a draw in between sees the next answer under a read still
  // on its way. A press given up on that draw would hand the focus to a
  // hand that is still spinning there.
  const calendarAnswered =
    !calendarReading &&
    calendarFailure !== pressedCalendarFailure &&
    (calendarFailure !== null || calendarStatus !== "readFailed");
  const calendarRetrying = pressedCalendarFailure !== null && !calendarAnswered;
  const calendarReload = useRef<HTMLButtonElement>(null);
  const calendarStatusText = useRef<HTMLSpanElement>(null);
  const calendarExpiredText = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (pressedCalendarFailure === null || !calendarAnswered) return;
    setPressedCalendarFailure(null);
    // The pressed hand kept the focus while it spun (`Button`), and is gone
    // once the events arrived: the focus fell back to the page. It goes to the status that took the hand's
    // place — where the seat left with the hand, to the place its calendar
    // names — or stays on the hand that is offered again; a focus the person
    // moved to another control is left alone.
    const next =
      calendarFailure !== null
        ? calendarReload.current
        : calendarStatus === "connected"
          ? calendarStatusText.current
          : calendarStatus === "expired"
            ? calendarExpiredText.current
            : calendarStatus === "none"
              ? (calendarWholeFocus?.() ?? null)
              : null;
    if (next === null) return;
    const focused = document.activeElement;
    if (focused === null || focused === calendarReload.current || focused.contains(next)) {
      next.focus();
    }
  }, [
    calendarAnswered,
    calendarFailure,
    pressedCalendarFailure,
    calendarStatus,
    calendarWholeFocus,
  ]);

  // Per-column busy segments — the same day-clip calculus as `segments`, kept
  // SEPARATE so busy can never widen the grid window (spec Design notes: a
  // late-night Google event must not stretch everyone's day).
  const busySegments = useMemo(() => {
    const out: { key: string; colIndex: number; startMin: number; endMin: number }[] = [];
    columns.forEach((col, colIndex) => {
      const dayStart = col.midnight.getTime();
      const dayEnd = dayStart + DAY_MIN * MINUTE_MS;
      busyIntervals.forEach((interval, index) => {
        const from = Math.max(interval.start.getTime(), dayStart);
        const to = Math.min(interval.end.getTime(), dayEnd);
        if (to <= from) return;
        out.push({
          key: `busy-${index}-${colIndex}`,
          colIndex,
          startMin: Math.round((from - dayStart) / MINUTE_MS),
          endMin: Math.round((to - dayStart) / MINUTE_MS),
        });
      });
    });
    return out;
  }, [columns, busyIntervals]);

  // The agreed-slot outlines: one frame per column a highlight
  // interval crosses; drawn above every band and never an input to anything.
  const highlightSegments = useMemo(() => {
    const out: { key: string; colIndex: number; startMin: number; endMin: number }[] = [];
    columns.forEach((col, colIndex) => {
      const dayStart = col.midnight.getTime();
      const dayEnd = dayStart + DAY_MIN * MINUTE_MS;
      for (const interval of highlight) {
        const endInstant = interval.end?.getTime() ?? interval.start.getTime() + 3_600_000;
        const from = Math.max(interval.start.getTime(), dayStart);
        const to = Math.min(endInstant, dayEnd);
        if (to <= from) continue;
        out.push({
          key: `highlight-${interval.id}-${colIndex}`,
          colIndex,
          startMin: Math.round((from - dayStart) / MINUTE_MS),
          endMin: Math.round((to - dayStart) / MINUTE_MS),
        });
      }
    });
    return out;
  }, [columns, highlight]);

  // With the lead surface off the boundary IS `now`: the hatch band between
  // now and the lead boundary collapses to nothing, and quick-add anchors
  // near the current time.
  const boundary = useMemo(
    () => (leadSurface ? leadTimeBoundary(now, lead, timeZone) : now),
    [leadSurface, now, lead, timeZone],
  );

  /** The hatch's lower edge for one column, in grid minutes; null = no hatch. */
  const hatchToMin = useCallback(
    (col: { date: string; midnight: Date }): number | null => {
      const dayStart = col.midnight.getTime();
      const dayEnd = dayStart + DAY_MIN * MINUTE_MS;
      const at = boundary.getTime();
      if (at >= dayEnd) return gridEnd;
      if (at <= dayStart) return null;
      const min = Math.round((at - dayStart) / MINUTE_MS);
      return Math.max(gridStart, Math.min(gridEnd, min));
    },
    [boundary],
  );

  // Split the shading at `now`. Elapsed time has no popover. Only the interval from
  // now to the notice boundary opens the setting.
  const pastToMin = useCallback(
    (col: { date: string; midnight: Date }): number | null => {
      const dayStart = col.midnight.getTime();
      const dayEnd = dayStart + DAY_MIN * MINUTE_MS;
      const at = now.getTime();
      if (at >= dayEnd) return gridEnd;
      if (at <= dayStart) return null;
      const min = Math.round((at - dayStart) / MINUTE_MS);
      return Math.max(gridStart, Math.min(gridEnd, min));
    },
    [now],
  );

  const weekdayLabels = useMemo(() => narrowWeekdayLabels(locale), [locale]);

  // ---- pointer drag (R2/R12) ------------------------------------------------
  const colsRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ colIndex: number; anchor: number } | null>(null);

  const columnMinutes = useCallback((colEl: HTMLElement, clientY: number): number => {
    const rect = colEl.getBoundingClientRect();
    const offsetMin = (clientY - rect.top) / PX_PER_MIN;
    const raw = gridStart + offsetMin;
    return Math.max(gridStart, Math.min(gridEnd, snap15(raw)));
  }, []);

  const cancelDraft = useCallback(() => {
    dragRef.current = null;
    setDraft(null);
  }, []);

  const cancelMove = useCallback(() => {
    moveRef.current = null;
    setMoveDraft(null);
  }, []);

  /** Column under `clientX`, defaulting to the gesture's current column (jsdom-safe). */
  const columnIndexAt = (clientX: number, fallback: number): number => {
    const cols = colsRef.current?.querySelectorAll<HTMLElement>("[data-col-index]");
    if (cols === undefined) return fallback;
    for (const colEl of cols) {
      const rect = colEl.getBoundingClientRect();
      if (isColumnUnderClientX(rect, clientX)) {
        return Number(colEl.dataset.colIndex);
      }
    }
    return fallback;
  };

  const beginSlotGesture = (
    event: ReactPointerEvent<HTMLElement>,
    slot: CalendarSlot,
    seg: { colIndex: number; startMin: number; endMin: number },
    mode: "move" | "resize-start" | "resize-end",
  ) => {
    event.stopPropagation();
    const colEl = colsRef.current?.querySelector<HTMLElement>(`[data-col-index="${seg.colIndex}"]`);
    if (colEl == null) return;
    const downMin = columnMinutes(colEl, event.clientY);
    moveRef.current = {
      slot,
      mode,
      grabOffsetMin: downMin - seg.startMin,
      durationMin: seg.endMin - seg.startMin,
      startMin: seg.startMin,
      endMin: seg.endMin,
      colIndex: seg.colIndex,
      moved: false,
      target: null,
    };
    if (event.pointerType !== "touch") event.preventDefault();
    try {
      (event.target as HTMLElement).setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort (a vanished pointer id throws).
    }
  };

  const onColumnPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const colEl = (event.target as HTMLElement).closest<HTMLElement>("[data-col-index]");
    if (colEl === null || colsRef.current === null) return;
    if (popover !== null) setPopover(null);
    const colIndex = Number(colEl.dataset.colIndex);
    const column = columns[colIndex];
    if (column === undefined) return;
    const startMin = columnMinutes(colEl, event.clientY);
    dragRef.current = { colIndex, anchor: startMin };
    setDraft({
      date: column.date,
      startMin,
      endMin: Math.min(startMin + DEFAULT_SLOT_DURATION_MIN, gridEnd),
      phase: "drag",
      repeating: false,
      days: [calendarWeekday(column.date)],
      until: addCalendarDays(column.date, DEFAULT_UNTIL_DAYS),
    });
    if (event.pointerType !== "touch") event.preventDefault();
    try {
      colEl.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort (a vanished pointer id throws).
    }
  };

  const onColumnPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const move = moveRef.current;
    if (move !== null) {
      const colIndex =
        move.mode === "move" ? columnIndexAt(event.clientX, move.colIndex) : move.colIndex;
      const colEl = colsRef.current?.querySelector<HTMLElement>(`[data-col-index="${colIndex}"]`);
      const column = columns[colIndex];
      if (colEl == null || column === undefined) return;
      const pointerMin = columnMinutes(colEl, event.clientY);
      let startMin = move.startMin;
      let endMin = move.endMin;
      if (move.mode === "move") {
        startMin = Math.max(
          gridStart,
          Math.min(snap15(pointerMin - move.grabOffsetMin), gridEnd - move.durationMin),
        );
        endMin = startMin + move.durationMin;
      } else if (move.mode === "resize-start") {
        startMin = Math.max(gridStart, Math.min(pointerMin, move.endMin - MIN_SLOT_DURATION_MIN));
      } else {
        endMin = Math.min(gridEnd, Math.max(pointerMin, move.startMin + MIN_SLOT_DURATION_MIN));
      }
      const changed =
        startMin !== move.startMin || endMin !== move.endMin || colIndex !== move.colIndex;
      if (changed) move.moved = true;
      move.target = { date: column.date, startMin, endMin };
      setMoveDraft({ slotId: move.slot.id, date: column.date, startMin, endMin });
      return;
    }
    const drag = dragRef.current;
    if (drag === null) return;
    const colEl = colsRef.current?.querySelector<HTMLElement>(
      `[data-col-index="${drag.colIndex}"]`,
    );
    if (colEl == null) return;
    const cur = columnMinutes(colEl, event.clientY);
    const dragStartMin = Math.min(drag.anchor, cur);
    let dragEndMin = Math.max(drag.anchor, cur);
    if (dragEndMin - dragStartMin < MIN_SLOT_DURATION_MIN)
      dragEndMin = Math.min(dragStartMin + DEFAULT_SLOT_DURATION_MIN, gridEnd);
    setDraft((prev) =>
      prev === null || prev.phase !== "drag"
        ? prev
        : { ...prev, startMin: dragStartMin, endMin: dragEndMin },
    );
  };

  const onColumnPointerUp = () => {
    const move = moveRef.current;
    if (move !== null) {
      const target = move.target;
      moveRef.current = null;
      setMoveDraft(null);
      if (move.moved && target !== null) {
        // A real drag never doubles as a click: the browser fires the click
        // synchronously after pointerup, so consume it — and clear the flag
        // on the next tick so it can never eat a LATER genuine click.
        suppressClickRef.current = true;
        setTimeout(() => {
          suppressClickRef.current = false;
        }, 0);
        const formData = new FormData();
        formData.set("_action", "move-slot");
        formData.set("slotId", move.slot.id);
        formData.set("date", target.date);
        formData.set("start", minutesToTime(target.startMin));
        formData.set("end", minutesToTime(target.endMin));
        formData.set("timeZone", timeZone);
        submitPayload(formData);
      }
      return;
    }
    if (dragRef.current === null) return;
    dragRef.current = null;
    setDraft((prev) => (prev === null ? prev : { ...prev, phase: "card" }));
  };

  const onColumnPointerCancel = () => {
    // A starting scroll (touch-action: pan-y) cancels creation and moves (R12).
    if (moveRef.current !== null) cancelMove();
    if (dragRef.current === null) return;
    cancelDraft();
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // An Escape the input method used cancels the composition in a field,
      // not the draft (D-430).
      if (inputMethodUsedKey(event)) return;
      if (moveDraft !== null) cancelMove();
      else if (draft !== null) cancelDraft();
      else setPopover(null);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [draft, moveDraft, cancelDraft, cancelMove]);

  // ---- occurrences preview (R2: the button counts; the server recounts) ----
  const occurrences = useMemo(() => {
    if (draft === null) return [];
    const startTime = minutesToTime(draft.startMin);
    const endTime = minutesToTime(draft.endMin);
    const dates = draft.repeating
      ? weekdayDatesInWindow(draft.date, draft.until, draft.days, true)
      : [draft.date];
    return availabilityOccurrences(dates, startTime, endTime, timeZone);
  }, [draft, timeZone]);

  const previewCount = useMemo(
    () =>
      occurrences?.filter(
        (occurrence) =>
          !slots.some(
            (slot) =>
              slot.startsAt.getTime() <= occurrence.startsAt.getTime() &&
              occurrence.endsAt.getTime() <= slot.endsAt.getTime(),
          ),
      ).length,
    [occurrences, slots],
  );

  /** The last calendar day any visible window can reach — the card date input's ceiling. */
  const maxCardDate = addCalendarDays(mondayDate, HORIZON_DAYS + visDays - 1);

  /** Move the visible window so `date` has a column (no-op when it already does). */
  const ensureDateVisible = (date: string) => {
    const offset = calendarDayDiff(mondayDate, date);
    if (offset >= visStart && offset < visStart + visDays) return;
    const aligned = narrow ? offset : Math.floor(offset / 7) * 7;
    setVisStart(Math.max(minVisStart, Math.min(aligned, HORIZON_DAYS)));
  };

  // The legend's Add availability button — also the keyboard path to the
  // card (§12): open on the soonest un-hatched day, near the current wall
  // time. The boundary day itself qualifies only when "around now" already
  // clears its hatch; otherwise the next day keeps the time near now.
  const openQuickAdd = () => {
    cancelMove();
    setPopover(null);
    const nowMin = zonedMinutesOfDay(now, timeZone);
    const startMin = Math.max(
      gridStart,
      Math.min(
        Math.ceil(nowMin / SNAP_STEP_MIN) * SNAP_STEP_MIN,
        gridEnd - DEFAULT_SLOT_DURATION_MIN,
      ),
    );
    let date = zonedCalendarDate(boundary, timeZone);
    if (
      zonedDateTimeToUtc(date, minutesToTime(startMin), timeZone).getTime() < boundary.getTime()
    ) {
      date = addCalendarDays(date, 1);
    }
    if (date > maxCardDate) date = maxCardDate;
    ensureDateVisible(date);
    setDraft({
      date,
      startMin,
      endMin: Math.min(startMin + DEFAULT_SLOT_DURATION_MIN, gridEnd),
      phase: "card",
      repeating: false,
      days: [calendarWeekday(date)],
      until: addCalendarDays(date, DEFAULT_UNTIL_DAYS),
    });
  };

  const confirmDraft = () => {
    if (draft === null) return;
    const formData = new FormData();
    formData.set("_action", "add-slots");
    formData.set("date", draft.date);
    formData.set("start", minutesToTime(draft.startMin));
    formData.set("end", minutesToTime(draft.endMin));
    formData.set("timeZone", timeZone);
    if (draft.repeating) {
      formData.set("repeat", "1");
      formData.set("weekdays", draft.days.join(","));
      formData.set("until", draft.until);
    }
    if (submitPayload(formData)) cancelDraft();
  };

  const deleteSlot = (slotId: string) => {
    const formData = new FormData();
    formData.set("_action", "delete-slot");
    formData.set("slotId", slotId);
    if (submitPayload(formData)) setPopover(null);
  };

  const saveLead = (next: InterviewLeadTime) => {
    const formData = new FormData();
    formData.set("_action", "save-lead-time");
    formData.set("value", String(next.value));
    formData.set("unit", next.unit);
    // Optimistic redraw ONLY when the rail accepted the dispatch — an
    // in-flight save ignores the submission, and a silently dropped POST
    // must not leave the hatch showing an unsaved pair.
    if (submitPayload(formData)) setLead(next);
  };

  // ---- popover positioning (desktop: anchored inside the wrap; narrow: bottom sheet) ----
  const wrapRef = useRef<HTMLDivElement>(null);
  // Mount lands the viewport with DEFAULT_SCROLL_MIN at its top edge; from
  // there the scroll position belongs to the user.
  useEffect(() => {
    const wrap = wrapRef.current;
    if (wrap !== null) wrap.scrollTop = DEFAULT_SCROLL_MIN * PX_PER_MIN;
  }, []);
  const popRef = useRef<HTMLDivElement>(null);
  const [popPosition, setPopPosition] = useState<{ left: number; top: number } | null>(null);
  // Literal custom-property bridges only (design:check rule 3): the narrow
  // bottom sheet ignores the vars, so 0px placeholders are harmless.
  const popLeft = `${popPosition?.left ?? 0}px`;
  const popTop = `${popPosition?.top ?? 0}px`;

  const anchorFor = (state: PopoverState | null): { colIndex: number; min: number } | null => {
    if (draft?.phase === "card") {
      const colIndex = columns.findIndex((col) => col.date === draft.date);
      return { colIndex: colIndex === -1 ? 0 : colIndex, min: draft.startMin };
    }
    if (state === null) return null;
    if (state.kind === "lead") {
      // The hatch names its own column; the legend pill has none and rides
      // today's (the range snapped back to today before opening).
      const colIndex = state.colIndex ?? columns.findIndex((col) => col.date === todayDate);
      return { colIndex: colIndex === -1 ? 0 : colIndex, min: gridStart };
    }
    const instant = state.kind === "slot" ? state.slot.startsAt : state.interview.startsAt;
    const date = zonedCalendarDate(instant, timeZone);
    const colIndex = columns.findIndex((col) => col.date === date);
    return {
      colIndex: colIndex === -1 ? 0 : colIndex,
      min: zonedMinutesOfDay(instant, timeZone),
    };
  };

  const popoverOpen = popover !== null || draft?.phase === "card";
  // biome-ignore lint/correctness/useExhaustiveDependencies: repositioning reads live layout; the listed keys name every reposition trigger.
  useLayoutEffect(() => {
    if (!popoverOpen || narrow) {
      setPopPosition(null);
      return;
    }
    const wrap = wrapRef.current;
    const pop = popRef.current;
    const anchor = anchorFor(popover);
    if (wrap === null || pop === null || anchor === null) return;
    const colEl = wrap.querySelector<HTMLElement>(`[data-col-index="${anchor.colIndex}"]`);
    if (colEl === null) return;
    let left =
      anchor.colIndex < columns.length / 2
        ? colEl.offsetLeft + colEl.offsetWidth + 10
        : colEl.offsetLeft - pop.offsetWidth - 10;
    left = Math.max(0, Math.min(left, wrap.offsetWidth - pop.offsetWidth - 4));
    let top = (anchor.min - gridStart) * PX_PER_MIN;
    if (popover?.kind === "lead") {
      // The lead popover edits a setting, not a grid position — meet the
      // viewer where they are instead of at the hatch's off-screen top.
      top = wrap.scrollTop + 12;
    }
    top = Math.max(0, Math.min(top, wrap.scrollHeight - pop.offsetHeight - 4));
    setPopPosition({ left, top });
    // Reveal with the smallest scroll that fits the popover — the quick-add
    // card can anchor far outside the current viewport.
    revealPopover(wrap, top, pop);
  }, [
    popoverOpen,
    narrow,
    popover,
    draft?.date,
    draft?.startMin,
    visStart,
    gridStart,
    columns.length,
  ]);

  // The step pressed with the focus on it keeps the focus once the press
  // reaches the edge and the step can no longer be pressed (D-395's shape,
  // carried to a step that sends nothing): the person keeps their place and
  // the next Tab goes to the neighbour.
  const { kept: keptStep, keep: keepStep, release: releaseStep } = useKeptHand<"prev" | "next">();

  const moveRange = (direction: -1 | 1) => {
    const step = visDays;
    let next = visStart + direction * step;
    // Clamp to HORIZON_DAYS itself (not −step): day anchor+84 is a legal
    // expansion target, so the window CONTAINING +12w must stay reachable —
    // the "no invisible block" rule (R1) applied to the horizon edge.
    if (!narrow) next = Math.floor(next / 7) * 7;
    next = Math.max(minVisStart, Math.min(next, HORIZON_DAYS));
    if (next === visStart) return;
    setVisStart(next);
    setPopover(null);
    // The card belongs to a day that just left the view — close it rather
    // than leave an invisible draft holding the rail.
    cancelDraft();
  };

  // Hour rules + gutter labels.
  const hourMarks = useMemo(() => {
    const marks: number[] = [];
    for (let min = gridStart; min <= gridEnd; min += 60) marks.push(min);
    return marks;
  }, []);

  const rangeStart = columns[0]?.midnight ?? now;
  const lastColumn = columns[columns.length - 1];
  const rangeEnd = lastColumn?.midnight ?? now;

  const blockLabel = (seg: (typeof segments)[number]): string => {
    if (seg.kind === "slot")
      return `${minutesToTime(seg.startMin)}${separator}${minutesToTime(seg.endMin)}`;
    if (seg.interview?.label !== undefined) return seg.interview.label;
    return seg.kind === "confirmed" ? t("blocks.confirmed") : t("blocks.proposed");
  };

  // What a narrow interview block draws: the caller's short name beside its
  // own label, the state word beside the default one, nothing beside a label
  // that came alone.
  const blockShortLabel = (seg: (typeof segments)[number]): string | undefined => {
    // An empty short name is no short name: the block draws its label's lines.
    if (seg.interview?.label !== undefined) return seg.interview.shortLabel || undefined;
    return seg.kind === "confirmed" ? t("blocks.confirmedShort") : t("blocks.proposedShort");
  };

  // Whether a narrow block gives its text the whole inside: a slot's times
  // and a name with a short form do, a name that came alone keeps the padding.
  const takesWholeInside = (seg: (typeof segments)[number]): boolean =>
    seg.kind === "slot" || blockShortLabel(seg) !== undefined;

  // What a block draws: a slot's two times as three elements, so a narrow
  // block can stack them; an interview's name in the lines the block holds.
  // `held` = the caller's own box around the text wears the narrow words.
  const blockText = (seg: (typeof segments)[number], placed = false, held = false): ReactNode => {
    if (seg.kind !== "slot") {
      return (
        <InterviewName label={blockLabel(seg)} shortLabel={blockShortLabel(seg)} held={held} />
      );
    }
    return placed ? (
      <TimeRange separator={separator} startMin={seg.startMin} endMin={seg.endMin} />
    ) : (
      <WholeLineTimes
        separator={separator}
        startMin={seg.startMin}
        endMin={seg.endMin}
        held={held}
      />
    );
  };

  // The ruler column takes its width from its own labels: every label, one
  // to a line and unseen, in the column of both grids, with the drawn
  // label's 2px of padding and the 8px it keeps to its right. A number
  // written here would hold only for the font and the letter spacing its
  // author looked at.
  const calGrid = `minmax(44px, max-content) repeat(${visDays}, 1fr)`;
  const rulerSizer = (
    <span
      aria-hidden="true"
      className={cn(
        "invisible block h-0 overflow-hidden whitespace-pre pr-2.5 pl-0.5 text-left",
        RULER_TEXT,
      )}
    >
      {hourMarks.map(minutesToTime).join("\n")}
    </span>
  );

  const popoverCard = (() => {
    if (draft?.phase === "card") return renderAddCard();
    if (popover === null) return null;
    if (popover.kind === "slot") return renderSlotPopover(popover.slot);
    if (popover.kind === "interview") return renderInterviewPopover(popover.interview);
    // Belt over suspenders: with the surface off no entry point exists.
    return leadSurface ? renderLeadPopover() : null;
  })();

  function popoverShellClasses(): string {
    // Use the shell layer for the fixed bottom sheet on narrow screens
    // (docs/design/README.md §8, stacking order).
    return cn(
      "border border-border bg-surface p-4 shadow-card",
      narrow
        ? "fixed inset-x-0 bottom-0 max-h-availability-sheet overflow-auto rounded-t-card"
        : "absolute w-availability-popover rounded-preview left-(--pop-left) top-(--pop-top)",
      !narrow && popPosition === null ? "invisible" : undefined,
      LAYER.shell,
    );
  }

  function renderAddCard() {
    if (draft === null) return null;
    const anchorWeekday = calendarWeekday(draft.date);
    const untilMin = draft.date;
    const untilMax = addCalendarDays(draft.date, MAX_UNTIL_DAYS);
    return (
      <div
        ref={popRef}
        role="dialog"
        aria-label={t("card.title")}
        data-testid="availability-add-card"
        className={popoverShellClasses()}
        style={{ "--pop-left": popLeft, "--pop-top": popTop } as CSSProperties}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <p className="m-0 mb-2.5 font-semibold text-title">{t("card.title")}</p>
        {/* Date on its own row, the time pair below — the pair never wraps
            between the range separator and the end time. */}
        <div className="flex flex-col items-start gap-2">
          <Input
            variant="compact"
            type="date"
            className="w-auto"
            value={draft.date}
            min={todayDate}
            max={maxCardDate}
            aria-label={t("card.dateLabel")}
            data-testid="availability-card-date"
            onChange={(event) => onCardDateChange(event.target.value)}
          />
          <div className="flex items-center gap-2">
            <Input
              variant="compact"
              type="time"
              step={900}
              className="w-auto"
              value={minutesToTime(draft.startMin)}
              aria-label={t("card.startLabel")}
              data-testid="availability-card-start"
              onChange={(event) => onCardTimeChange("start", event.target.value)}
            />
            <span aria-hidden="true" className="text-fg-faint">
              {separator}
            </span>
            <Input
              variant="compact"
              type="time"
              step={900}
              className="w-auto"
              value={minutesToTime(draft.endMin)}
              aria-label={t("card.endLabel")}
              data-testid="availability-card-end"
              onChange={(event) => onCardTimeChange("end", event.target.value)}
            />
          </div>
        </div>
        <label className="coarse-hit-target mt-3 flex cursor-pointer items-center gap-2">
          <input
            type="checkbox"
            checked={draft.repeating}
            data-testid="availability-card-repeat"
            onChange={(event) =>
              setDraft((prev) =>
                prev === null ? prev : { ...prev, repeating: event.target.checked },
              )
            }
          />
          <span className="text-meta">{t("card.repeat")}</span>
        </label>
        {draft.repeating ? (
          <div className="mt-3 border-border-soft border-t pt-3">
            <p className="m-0 text-fg-muted text-sub">{t("card.repeatDays")}</p>
            <div className="mt-2 mb-3.5 flex gap-1.5 pointer-coarse:gap-0">
              {MONDAY_FIRST.map((jsDay) => {
                const on = draft.days.includes(jsDay);
                const isAnchor = jsDay === anchorWeekday;
                return (
                  <button
                    key={jsDay}
                    type="button"
                    aria-pressed={on}
                    aria-disabled={isAnchor}
                    title={isAnchor ? t("card.anchorLocked") : undefined}
                    data-testid={`availability-card-weekday-${jsDay}`}
                    className={cn(
                      "coarse-hit-height inline-flex items-center justify-center rounded-full border-0 bg-transparent p-0 pointer-coarse:flex-1",
                      FOCUS_RING,
                      isAnchor ? "cursor-default" : "cursor-pointer",
                    )}
                    onClick={() => {
                      if (isAnchor) return;
                      setDraft((prev) => {
                        if (prev === null) return prev;
                        const days = prev.days.includes(jsDay)
                          ? prev.days.filter((d) => d !== jsDay)
                          : [...prev.days, jsDay].sort((a, b) => a - b);
                        return { ...prev, days };
                      });
                    }}
                  >
                    <span
                      className={cn(
                        "inline-flex h-8 w-8 items-center justify-center rounded-full border text-meta",
                        on
                          ? "border-wire-solid bg-wire-solid font-semibold text-wire-on-solid"
                          : "border-border bg-surface text-fg-muted",
                      )}
                    >
                      {weekdayLabels[jsDay]}
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-fg-muted text-sub">{t("card.untilLabel")}</span>
              <Input
                variant="compact"
                type="date"
                className="w-auto"
                value={draft.until}
                min={untilMin}
                max={untilMax}
                aria-label={t("card.untilLabel")}
                data-testid="availability-card-until"
                onChange={(event) => onUntilChange(event.target.value)}
              />
              {/* The two shortcuts are one group: where they do not both fit
                  beside the date, they go to the next line together. */}
              <div className="flex items-center gap-2">
                {(
                  [
                    ["availability-card-chip-2w", 14, t("card.chipTwoWeeks")],
                    ["availability-card-chip-4w", 28, t("card.chipFourWeeks")],
                  ] as const
                ).map(([testId, days, label]) => {
                  const value = addCalendarDays(draft.date, days);
                  const active = draft.until === value;
                  return (
                    <Button
                      key={testId}
                      type="button"
                      size="control-compact"
                      data-testid={testId}
                      className={cn(active ? "border-wire bg-wire-tint text-wire-text" : undefined)}
                      onClick={() =>
                        setDraft((prev) => (prev === null ? prev : { ...prev, until: value }))
                      }
                    >
                      {label}
                    </Button>
                  );
                })}
              </div>
            </div>
          </div>
        ) : null}
        <div className="mt-3.5 flex justify-end gap-2">
          <Button
            type="button"
            size="sm"
            data-testid="availability-card-cancel"
            onClick={cancelDraft}
          >
            {t("card.cancel")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="solid"
            disabled={busy || (draft.repeating && previewCount === 0)}
            data-testid="availability-card-confirm"
            onClick={confirmDraft}
          >
            {draft.repeating && previewCount !== undefined
              ? t("card.addCount", { added: previewCount })
              : t("card.add")}
          </Button>
        </div>
      </div>
    );
  }

  // A date change re-anchors the card: the OLD anchor's weekday drops out of
  // the repeat set, the new date's weekday joins (and locks), extra weekdays
  // survive, until re-clamps, and the window scrolls so the day is visible.
  function onCardDateChange(value: string) {
    if (!DATE_PATTERN.test(value)) return;
    let date = value;
    // The card never lands on an elapsed day — today is the floor.
    if (date < todayDate) date = todayDate;
    if (date > maxCardDate) date = maxCardDate;
    setDraft((prev) => {
      if (prev === null || prev.date === date) return prev;
      const previousAnchor = calendarWeekday(prev.date);
      const anchor = calendarWeekday(date);
      const days = prev.days.filter((day) => day !== previousAnchor && day !== anchor);
      days.push(anchor);
      days.sort((a, b) => a - b);
      const maxUntil = addCalendarDays(date, MAX_UNTIL_DAYS);
      let until = prev.until;
      if (until < date) until = addCalendarDays(date, DEFAULT_UNTIL_DAYS);
      if (until > maxUntil) until = maxUntil;
      return { ...prev, date, days, until };
    });
    ensureDateVisible(date);
  }

  function onCardTimeChange(which: "start" | "end", value: string) {
    if (!TIME_PATTERN.test(value)) return;
    const [h = 0, m = 0] = value.split(":").map(Number);
    const min = h * 60 + m;
    setDraft((prev) => {
      if (prev === null) return prev;
      const startMin = which === "start" ? min : prev.startMin;
      const endMin = which === "end" ? min : prev.endMin;
      if (endMin <= startMin) {
        toast({ title: t("errors.invalidInterval"), dedupeKey: "availability-card-order" });
        return prev;
      }
      return { ...prev, startMin, endMin };
    });
  }

  function onUntilChange(value: string) {
    if (!DATE_PATTERN.test(value)) return;
    setDraft((prev) => {
      if (prev === null) return prev;
      let next = value;
      if (next < prev.date) next = prev.date;
      const max = addCalendarDays(prev.date, MAX_UNTIL_DAYS);
      if (next > max) {
        next = max;
        toast({ title: t("card.untilClamped"), dedupeKey: "availability-until-clamp" });
      }
      return { ...prev, until: next };
    });
  }

  function renderSlotPopover(slot: CalendarSlot) {
    return (
      <div
        ref={popRef}
        role="dialog"
        aria-label={t("slotPopover.title")}
        data-testid="availability-slot-popover"
        className={popoverShellClasses()}
        style={{ "--pop-left": popLeft, "--pop-top": popTop } as CSSProperties}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <p className="m-0 mb-2 font-semibold text-title">{t("slotPopover.title")}</p>
        <p className="m-0 text-meta">
          {formatSlotLabel(slot.startsAt, slot.endsAt, timeZone, locale, separator)}
        </p>
        <div className="mt-3.5 flex justify-end gap-2">
          <Button
            type="button"
            size="sm"
            data-testid="availability-slot-popover-close"
            onClick={() => setPopover(null)}
          >
            {t("slotPopover.close")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="danger"
            disabled={busy}
            data-testid="availability-slot-popover-delete"
            onClick={() => deleteSlot(slot.id)}
          >
            {t("slotPopover.delete")}
          </Button>
        </div>
      </div>
    );
  }

  function renderInterviewPopover(interview: CalendarInterview) {
    const proposed = interview.status === "proposed";
    const title =
      interview.label ??
      (proposed ? t("interviewPopover.proposedTitle") : t("interviewPopover.confirmedTitle"));
    return (
      <div
        ref={popRef}
        role="dialog"
        aria-label={title}
        data-testid="availability-interview-popover"
        className={popoverShellClasses()}
        style={{ "--pop-left": popLeft, "--pop-top": popTop } as CSSProperties}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <p className="m-0 mb-2 font-semibold text-title">{title}</p>
        <p className="m-0 text-meta">
          {formatSlotLabel(interview.startsAt, interview.endsAt, timeZone, locale, separator)}
        </p>
        <p className="m-0 mt-2.5 text-fg-faint text-sub">
          {proposed ? t("interviewPopover.proposedNote") : t("interviewPopover.confirmedNote")}
        </p>
        <div className="mt-3.5 flex flex-wrap items-center justify-end gap-3">
          {interview.roomHref !== undefined && interview.roomHref !== null ? (
            // Display only (D-139): the calendar's one door is the room with
            // the company, where the hands live.
            <Link
              to={interview.roomHref}
              className={cn(STANDALONE_LINK_CLASSES, "text-sub")}
              data-testid="availability-interview-popover-room"
            >
              {t("interviewPopover.openRoom")}
            </Link>
          ) : null}
          <Button
            type="button"
            size="sm"
            data-testid="availability-interview-popover-close"
            onClick={() => setPopover(null)}
          >
            {t("interviewPopover.close")}
          </Button>
        </div>
      </div>
    );
  }

  function renderLeadPopover() {
    const max = INTERVIEW_LEAD_TIME_MAX[lead.unit];
    return (
      <div
        ref={popRef}
        role="dialog"
        aria-label={t("lead.title")}
        data-testid="availability-lead-popover"
        className={popoverShellClasses()}
        style={{ "--pop-left": popLeft, "--pop-top": popTop } as CSSProperties}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <p className="m-0 mb-1.5 font-semibold text-title">{t("lead.title")}</p>
        <p className="m-0 mb-2.5 text-fg-faint text-sub">{t("lead.intro")}</p>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-fg-muted text-sub">{t("lead.before")}</span>
          <Input
            variant="compact"
            type="number"
            min={0}
            max={max}
            value={lead.value}
            className="w-16"
            aria-label={t("lead.title")}
            data-testid="availability-lead-value"
            onChange={(event) => {
              if (event.target.value.trim() === "") return;
              const raw = Math.round(Number(event.target.value));
              if (!Number.isFinite(raw)) return;
              const value = Math.max(0, Math.min(raw, max));
              saveLead({ value, unit: lead.unit });
            }}
          />
          <Select
            variant="compact"
            value={lead.unit}
            aria-label={t("lead.title")}
            data-testid="availability-lead-unit"
            onChange={(event) => {
              const unit = event.target.value as InterviewLeadTimeUnit;
              if (unit === lead.unit) return;
              // ×24 / ÷24 rounding + clamp (R11).
              const value =
                unit === "hour"
                  ? Math.min(lead.value * 24, INTERVIEW_LEAD_TIME_MAX.hour)
                  : Math.min(Math.round(lead.value / 24), INTERVIEW_LEAD_TIME_MAX.day);
              saveLead({ value, unit });
            }}
          >
            <option value="day">{t("lead.unitDay")}</option>
            <option value="hour">{t("lead.unitHour")}</option>
          </Select>
          <span className="text-fg-muted text-sub">{t("lead.after")}</span>
        </div>
        <div className="mt-3.5 flex justify-end">
          <Button
            type="button"
            size="sm"
            data-testid="availability-lead-close"
            onClick={() => setPopover(null)}
          >
            {t("lead.close")}
          </Button>
        </div>
      </div>
    );
  }

  const ghost = draft !== null ? columns.findIndex((col) => col.date === draft.date) : -1;

  return (
    <div data-testid="availability-calendar">
      <div className="mb-3.5 flex flex-wrap items-center gap-2.5">
        {/* The window's step is the glyph and the word (D-234, §12); the range
            beside them says how far the window moves (3 or 7 days). The row
            wraps instead of squeezing: the words never break and the range
            keeps its reservation. Below `sm` the trio (≈330px) cannot share
            one line, so the range takes the first line whole and the two
            steps sit together under it (D-234 (3)). The skeletons in
            `calendar.tsx` / `org-calendar.tsx` mirror this face. */}
        <Button
          type="button"
          size="sm"
          className={TOOLBAR_STEP_CLASSES}
          disabled={visStart <= minVisStart}
          keepsFocus={keptStep === "prev"}
          data-testid="availability-prev"
          onClick={(event) => {
            keepStep("prev", event.currentTarget);
            moveRange(-1);
          }}
          onBlur={(event) => releaseStep("prev", event.currentTarget)}
        >
          <span aria-hidden="true">‹</span>
          {t("toolbar.prev")}
        </Button>
        <span className={TOOLBAR_RANGE_CLASSES} data-testid="availability-week-range">
          {formatZonedDateRange(rangeStart, rangeEnd, timeZone, locale, separator)}
        </span>
        <Button
          type="button"
          size="sm"
          className={TOOLBAR_STEP_CLASSES}
          disabled={visStart >= HORIZON_DAYS}
          keepsFocus={keptStep === "next"}
          data-testid="availability-next"
          onClick={(event) => {
            keepStep("next", event.currentTarget);
            moveRange(1);
          }}
          onBlur={(event) => releaseStep("next", event.currentTarget)}
        >
          {t("toolbar.next")}
          <span aria-hidden="true">›</span>
        </Button>
        {toolbarExtra}
        {/* Each external calendar state shares a dot, status and Settings link
            (ADR-0169). Users manage connections in Settings. A failed read
            offers a retry for the week (D-295). An expired connection requires a visit
            to Settings (D-445). */}
        {calendarStatus !== "none" ? (
          <span
            className={cn(
              "ml-auto text-fg-faint text-sub",
              calendarStatus === "readFailed" &&
                "flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1",
            )}
            data-testid={`availability-calendar-status-${calendarStatus}`}
          >
            <span className={calendarStatus === "readFailed" ? "min-w-0" : undefined}>
              <span
                aria-hidden="true"
                className={cn(
                  "mr-1.5 inline-block size-2 rounded-full",
                  calendarStatus === "connected" ? "bg-success-text" : "bg-error-text",
                )}
              />
              {calendarStatus === "readFailed" || calendarStatus === "expired" ? null : (
                <span
                  ref={calendarStatusText}
                  tabIndex={-1}
                  className={cn("rounded-input", FOCUS_RING)}
                  data-testid="availability-calendar-status-text"
                >
                  {t(
                    calendarStatus === "connected"
                      ? "toolbar.calendarConnected"
                      : "toolbar.calendarUnconnected",
                  )}
                </span>
              )}
              {/* Resident, so the sentence is announced when it arrives. A
                  pressed read takes it out of the announcement until its
                  answer, so a second failure is said again; a week walked to,
                  or a save, that fails again leaves it as it is. */}
              <span role="status" data-testid="availability-calendar-read-failed">
                {calendarStatus === "readFailed" && !calendarRetrying
                  ? t("toolbar.calendarReadFailed", {
                      defaultValue: "Could not load Google events",
                    })
                  : ""}
              </span>
              {/* Resident too, so an expiry the read finds is announced the
                  moment the seat changes to it. */}
              <span
                ref={calendarExpiredText}
                role="status"
                tabIndex={calendarStatus === "expired" ? -1 : undefined}
                className={
                  calendarStatus === "expired" ? cn("rounded-input", FOCUS_RING) : undefined
                }
                data-testid="availability-calendar-expired"
              >
                {calendarStatus === "expired"
                  ? t("toolbar.calendarExpired", {
                      defaultValue: "A Google Calendar connection has expired",
                    })
                  : ""}
              </span>
              {calendarStatus === "readFailed" && calendarRetrying ? (
                <span aria-hidden="true">
                  {t("toolbar.calendarReadFailed", {
                    defaultValue: "Could not load Google events",
                  })}
                </span>
              ) : null}
            </span>
            <span
              className={
                calendarStatus === "readFailed"
                  ? "inline-flex items-center gap-x-2 whitespace-nowrap"
                  : undefined
              }
            >
              {calendarStatus === "readFailed" ? (
                <Button
                  ref={calendarReload}
                  type="button"
                  size="sm"
                  busy={calendarReading}
                  disabled={calendarReading}
                  data-testid="availability-calendar-read-failed-retry"
                  onClick={() => {
                    if (calendarFailure === null) return;
                    setPressedCalendarFailure(calendarFailure);
                    calendarRead?.reload();
                  }}
                >
                  {t("common:error.reload", { defaultValue: "Reload" })}
                </Button>
              ) : null}
              <span>
                {" · "}
                <Link
                  to={settingsConnectionsHref}
                  preventScrollReset
                  className={cn("inline-link", FOCUS_RING)}
                  data-testid="availability-calendar-settings-link"
                >
                  {t("toolbar.calendarSettings")}
                </Link>
              </span>
            </span>
          </span>
        ) : null}
      </div>

      <div
        className="grid pb-1.5 text-center text-fg-faint text-sub grid-cols-(--cal-grid)"
        style={{ "--cal-grid": calGrid } as CSSProperties}
        data-testid="availability-day-heads"
      >
        {rulerSizer}
        {columns.map((col) => (
          <span key={col.date}>
            {`${weekdayLabels[calendarWeekday(col.date)]} ${Number(col.date.slice(8))}`}
          </span>
        ))}
      </div>

      <section
        ref={wrapRef}
        className="relative max-h-availability-viewport overflow-y-auto scrollbar-none"
        aria-label={t("scrollRegionLabel")}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the named overflow region must enter the tab order so keyboard users can scroll it.
        tabIndex={0}
        data-testid="availability-scroll-region"
      >
        {/* The grid is a stacking context of its own (`isolate`, D-352):
            its z-20 / z-30 / z-40 order the hatch, the blocks and the now
            line among themselves only, so the card, the three popovers, the
            narrow bottom sheet and the shell header (`LAYER.shell`) all
            paint above everything inside it. */}
        <div
          ref={colsRef}
          className="relative isolate grid grid-cols-(--cal-grid) h-(--cal-h)"
          style={
            {
              "--cal-grid": calGrid,
              "--cal-h": `${gridHeight}px`,
            } as CSSProperties
          }
          {...(readOnly
            ? {}
            : {
                onPointerDown: onColumnPointerDown,
                onPointerMove: onColumnPointerMove,
                onPointerUp: onColumnPointerUp,
                onPointerCancel: onColumnPointerCancel,
              })}
        >
          <div className={cn("relative text-fg-faint", RULER_TEXT)}>
            {rulerSizer}
            {/* The half-clipped edge labels (0:00/24:00) are dropped — the
                container edge already says where the day ends. */}
            {hourMarks
              .filter((min) => min !== gridStart && min !== gridEnd)
              .map((min) => (
                <span
                  key={min}
                  className="-translate-y-1/2 absolute right-2 bg-surface px-0.5 top-(--mark-top)"
                  style={{ "--mark-top": `${(min - gridStart) * PX_PER_MIN}px` } as CSSProperties}
                >
                  {minutesToTime(min)}
                </span>
              ))}
          </div>
          {columns.map((col, colIndex) => {
            const hatchTo = hatchToMin(col);
            const pastTo = pastToMin(col);
            const leadFrom = pastTo ?? gridStart;
            return (
              <div
                key={col.date}
                data-col-index={colIndex}
                className={cn(
                  "relative touch-pan-y border-border-soft border-l",
                  readOnly ? "cursor-default" : "cursor-crosshair",
                )}
              >
                {hourMarks.map((min) => (
                  <div
                    key={min}
                    aria-hidden="true"
                    className="pointer-events-none absolute right-0 left-0 border-border-soft border-t top-(--mark-top)"
                    style={{ "--mark-top": `${(min - gridStart) * PX_PER_MIN}px` } as CSSProperties}
                  />
                ))}
                {/* Google busy bands (ADR-0169): display only — non-interactive,
                    under every block, clipped to the grid window (busy never
                    widens it), and never an input to add/exclude logic. */}
                {busySegments
                  .filter((seg) => seg.colIndex === colIndex)
                  .map((seg) => {
                    const fromMin = Math.max(seg.startMin, gridStart);
                    const toMin = Math.min(seg.endMin, gridEnd);
                    if (toMin <= fromMin) return null;
                    const duration = toMin - fromMin;
                    return (
                      <div
                        key={seg.key}
                        aria-hidden="true"
                        className="pointer-events-none absolute right-0.5 left-0.5 overflow-hidden rounded-slot bg-ink-tint px-1.5 py-0.5 text-left text-fg-muted text-sub leading-snug top-(--blk-top) h-(--blk-h)"
                        style={
                          {
                            "--blk-top": `${(fromMin - gridStart) * PX_PER_MIN}px`,
                            "--blk-h": `${duration * PX_PER_MIN}px`,
                          } as CSSProperties
                        }
                        data-testid={`availability-busy-${seg.key}`}
                      >
                        {duration >= BUSY_LABEL_MIN_DURATION_MIN ? t("legend.busy") : null}
                      </div>
                    );
                  })}
                {segments
                  .filter((seg) => seg.colIndex === colIndex)
                  .map((seg, _index, inColumn) => {
                    const extent = drawnExtent(seg);
                    const top = extent.top;
                    const height = extent.bottom - extent.top;
                    // An interview is drawn over a slot it shares time with:
                    // the slot's times go where no interview covers them.
                    const stretch =
                      seg.kind === "slot"
                        ? uncoveredStretch(
                            extent,
                            inColumn.filter((other) => other.kind !== "slot").map(drawnExtent),
                          )
                        : undefined;
                    // The times of a slot under an interview: centred in the
                    // uncovered stretch, inside the slot's border. The empty
                    // first item makes the times the second in a wrapping
                    // column, so times taller than the stretch wrap out of
                    // the box whole and are cut — never half a line, never
                    // one line of two. The box clips and does not scroll:
                    // a search in the page cannot bring the cut times back.
                    const freeTop = stretch ? Math.max(stretch.top - top, SLOT_BORDER_PX) : 0;
                    const freeBottom = stretch
                      ? Math.min(stretch.bottom - top, height - SLOT_BORDER_PX)
                      : 0;
                    const placedTimes = stretch ? (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-x-0 flex flex-col flex-wrap justify-center overflow-clip top-(--free-top) h-(--free-h)"
                        style={
                          {
                            "--free-top": `${freeTop - SLOT_BORDER_PX}px`,
                            "--free-h": `${Math.max(freeBottom - freeTop, 0)}px`,
                          } as CSSProperties
                        }
                        data-testid={`availability-slot-times-${seg.slot?.id}`}
                      >
                        <span className="w-full" />
                        <span className={cn("w-full px-1.5", NARROW_PLACED_TEXT)}>
                          {blockText(seg, true)}
                        </span>
                      </span>
                    ) : null;
                    // z-30: blocks stay operable above the lead/past
                    // overlays (z-20) — a slot inside the hatch or the past
                    // is still the person's to click and move.
                    const positional =
                      "@container absolute right-0.5 left-0.5 z-30 overflow-hidden rounded-slot px-1.5 py-0.5 text-left text-sub leading-snug top-(--blk-top) h-(--blk-h)";
                    // The display-only face of a block: the same box and
                    // paint as the button, with the label where a button
                    // puts it — centred while it fits, packed to the top
                    // once it does not, which is what an auto margin does
                    // and `justify-center` does not. The centring box is the
                    // one that takes a narrow block's whole inside: a box
                    // inside it reaching past its edges would read as content
                    // wider than its box.
                    const display = (testId: string, face: string, spoken: string) => (
                      <div
                        key={seg.key}
                        className={cn(positional, "flex cursor-default flex-col", face)}
                        style={
                          { "--blk-top": `${top}px`, "--blk-h": `${height}px` } as CSSProperties
                        }
                        data-testid={testId}
                      >
                        <span className="sr-only">{spoken}</span>
                        {stretch === undefined ? (
                          <span
                            aria-hidden="true"
                            className={cn(
                              "my-auto",
                              takesWholeInside(seg) ? NARROW_BLOCK_TEXT : undefined,
                            )}
                          >
                            {blockText(seg, false, true)}
                          </span>
                        ) : (
                          placedTimes
                        )}
                      </div>
                    );
                    if (seg.kind === "slot" && seg.slot !== undefined) {
                      const slot = seg.slot;
                      const spoken = `${t("slotPopover.title")} ${formatSlotLabel(slot.startsAt, slot.endsAt, timeZone, locale, separator)}`;
                      if (readOnly) {
                        return display(
                          `availability-block-slot-${slot.id}`,
                          "border border-wire bg-wire-tint text-wire-text",
                          spoken,
                        );
                      }
                      // Move/resize only when the row lives wholly inside
                      // this column's day — a midnight-crossing merged row
                      // keeps click-and-delete as its precise edit path.
                      const dayStart = col.midnight.getTime();
                      const whollyInColumn =
                        slot.startsAt.getTime() >= dayStart &&
                        slot.endsAt.getTime() <= dayStart + DAY_MIN * MINUTE_MS;
                      const dragging = moveDraft?.slotId === slot.id;
                      return (
                        <button
                          key={seg.key}
                          type="button"
                          className={cn(
                            positional,
                            FOCUS_RING,
                            "border border-wire bg-wire-tint text-wire-text",
                            // The open hand announces draggability; the
                            // midnight-crossing row only opens its popover.
                            whollyInColumn
                              ? cn("touch-none", dragging ? "cursor-grabbing" : "cursor-grab")
                              : "cursor-pointer",
                            dragging ? "opacity-50" : undefined,
                          )}
                          style={
                            { "--blk-top": `${top}px`, "--blk-h": `${height}px` } as CSSProperties
                          }
                          data-testid={`availability-block-slot-${slot.id}`}
                          aria-label={spoken}
                          onPointerDown={(event) => {
                            if (whollyInColumn) beginSlotGesture(event, slot, seg, "move");
                            else event.stopPropagation();
                          }}
                          onClick={(event) => {
                            event.stopPropagation();
                            if (suppressClickRef.current) {
                              suppressClickRef.current = false;
                              return;
                            }
                            cancelDraft();
                            setPopover({ kind: "slot", slot });
                          }}
                        >
                          {stretch === undefined ? blockText(seg) : placedTimes}
                          {whollyInColumn ? (
                            <>
                              <span
                                aria-hidden="true"
                                className="absolute inset-x-0 top-0 h-1.5 cursor-ns-resize"
                                data-testid={`availability-resize-start-${slot.id}`}
                                onPointerDown={(event) =>
                                  beginSlotGesture(event, slot, seg, "resize-start")
                                }
                              />
                              <span
                                aria-hidden="true"
                                className="absolute inset-x-0 bottom-0 h-1.5 cursor-ns-resize"
                                data-testid={`availability-resize-end-${slot.id}`}
                                onPointerDown={(event) =>
                                  beginSlotGesture(event, slot, seg, "resize-end")
                                }
                              />
                            </>
                          ) : null}
                        </button>
                      );
                    }
                    if (seg.interview === undefined) return null;
                    const interview = seg.interview;
                    const proposed = seg.kind === "proposed";
                    const face = proposed ? PROPOSED_FACE : "bg-wire-solid text-wire-on-solid";
                    const spoken = `${blockLabel(seg)} ${formatSlotLabel(interview.startsAt, interview.endsAt, timeZone, locale, separator)}`;
                    if (readOnly) {
                      return display(`availability-block-interview-${interview.id}`, face, spoken);
                    }
                    return (
                      <button
                        key={seg.key}
                        type="button"
                        className={cn(positional, FOCUS_RING, face)}
                        style={
                          { "--blk-top": `${top}px`, "--blk-h": `${height}px` } as CSSProperties
                        }
                        data-testid={`availability-block-interview-${interview.id}`}
                        aria-label={spoken}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          cancelDraft();
                          setPopover({ kind: "interview", interview });
                        }}
                      >
                        {blockText(seg)}
                      </button>
                    );
                  })}
                {highlightSegments
                  .filter((seg) => seg.colIndex === colIndex)
                  .map((seg) => {
                    const fromMin = Math.max(seg.startMin, gridStart);
                    const toMin = Math.min(seg.endMin, gridEnd);
                    if (toMin <= fromMin) return null;
                    return (
                      <div
                        key={seg.key}
                        aria-hidden="true"
                        className="pointer-events-none absolute right-0 left-0 z-40 rounded-slot border-2 border-wire top-(--blk-top) h-(--blk-h)"
                        style={
                          {
                            "--blk-top": `${(fromMin - gridStart) * PX_PER_MIN}px`,
                            "--blk-h": `${Math.max((toMin - fromMin) * PX_PER_MIN, MIN_BLOCK_HEIGHT_PX)}px`,
                          } as CSSProperties
                        }
                        data-testid={`availability-highlight-${seg.key}`}
                      />
                    );
                  })}
                {moveDraft !== null && moveDraft.date === col.date ? (
                  <div
                    aria-hidden="true"
                    className="@container pointer-events-none absolute right-0.5 left-0.5 z-10 overflow-hidden rounded-slot border border-wire bg-wire-tint-strong px-1.5 py-0.5 text-sub text-wire-text leading-snug top-(--blk-top) h-(--blk-h)"
                    style={
                      {
                        "--blk-top": `${(moveDraft.startMin - gridStart) * PX_PER_MIN}px`,
                        "--blk-h": `${(moveDraft.endMin - moveDraft.startMin) * PX_PER_MIN}px`,
                      } as CSSProperties
                    }
                    data-testid="availability-move-ghost"
                  >
                    <WholeLineTimes
                      separator={separator}
                      startMin={moveDraft.startMin}
                      endMin={moveDraft.endMin}
                    />
                  </div>
                ) : null}
                {ghost === colIndex && draft !== null ? (
                  <div
                    aria-hidden="true"
                    className="@container pointer-events-none absolute right-0.5 left-0.5 z-10 overflow-hidden rounded-slot border border-wire bg-wire-tint-strong px-1.5 py-0.5 text-sub text-wire-text leading-snug top-(--blk-top) h-(--blk-h)"
                    style={
                      {
                        "--blk-top": `${(draft.startMin - gridStart) * PX_PER_MIN}px`,
                        "--blk-h": `${(draft.endMin - draft.startMin) * PX_PER_MIN}px`,
                      } as CSSProperties
                    }
                    data-testid="availability-draft-ghost"
                  >
                    <WholeLineTimes
                      separator={separator}
                      startMin={draft.startMin}
                      endMin={draft.endMin}
                    />
                  </div>
                ) : null}
                {pastTo !== null && pastTo > gridStart ? (
                  // Elapsed time is a switched-off input region: a neutral
                  // dimming film mutes whatever sits under it, and the
                  // default cursor (never the column's crosshair) promises
                  // nothing — no create, no popover. The minimum notice setting
                  // cannot move the past.
                  // The pointerdown stop only keeps drag-create out of the past;
                  // there is nothing to operate here.
                  <div
                    className="absolute right-0 left-0 z-20 cursor-default bg-past-wash top-(--hatch-top) h-(--hatch-h)"
                    style={
                      {
                        "--hatch-top": "0px",
                        "--hatch-h": `${(pastTo - gridStart) * PX_PER_MIN}px`,
                      } as CSSProperties
                    }
                    data-testid={`availability-past-overlay-${colIndex}`}
                    onPointerDown={(event) => event.stopPropagation()}
                  />
                ) : null}
                {hatchTo !== null && hatchTo > leadFrom ? (
                  // biome-ignore lint/a11y/noStaticElementInteractions: the hatch is a pointer shortcut; the legend's minimum notice button is the keyboard path to the same popover.
                  // biome-ignore lint/a11y/useKeyWithClickEvents: same keyboard path — the legend button.
                  <div
                    className="absolute right-0 left-0 z-20 cursor-pointer bg-lead-hatch top-(--hatch-top) h-(--hatch-h)"
                    style={
                      {
                        "--hatch-top": `${(leadFrom - gridStart) * PX_PER_MIN}px`,
                        "--hatch-h": `${(hatchTo - leadFrom) * PX_PER_MIN}px`,
                      } as CSSProperties
                    }
                    title={t("lead.overlayTitle")}
                    data-testid={`availability-lead-overlay-${colIndex}`}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      cancelDraft();
                      setPopover({ kind: "lead", colIndex });
                    }}
                  />
                ) : null}
                {col.date === todayDate &&
                zonedMinutesOfDay(now, timeZone) >= gridStart &&
                zonedMinutesOfDay(now, timeZone) <= gridEnd ? (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute right-0 left-0 z-40 h-0.5 bg-error-text top-(--now-top)"
                    style={
                      {
                        "--now-top": `${(zonedMinutesOfDay(now, timeZone) - gridStart) * PX_PER_MIN}px`,
                      } as CSSProperties
                    }
                    data-testid="availability-now-line"
                  />
                ) : null}
              </div>
            );
          })}
        </div>
        {popoverCard}
      </section>

      <div className="mt-2.5 flex flex-wrap items-center gap-3.5 border-border-soft border-t pt-3 text-fg-muted text-sub">
        <span>
          <span className="mr-1.5 inline-block h-3 w-3 rounded-tile border border-wire bg-wire-tint align-text-top" />
          {t("legend.slot")}
        </span>
        {calendarOverlaid ? (
          <span data-testid="availability-legend-busy">
            <span className="mr-1.5 inline-block h-3 w-3 rounded-tile bg-ink-tint align-text-top" />
            {t("legend.busy")}
          </span>
        ) : null}
        <span>
          <span className="mr-1.5 inline-block h-3 w-3 rounded-tile bg-wire-solid align-text-top" />
          {t("legend.confirmed")}
        </span>
        {proposedLegend ? (
          <span>
            <span className="mr-1.5 inline-block h-3 w-3 rounded-tile border border-amber bg-amber-tint align-text-top" />
            {t("legend.proposed")}
          </span>
        ) : null}
        {/* A value-bearing pill, not a bare legend word: the setting's
            discoverable entrance (the hatch click stays as the in-place
            shortcut). */}
        {leadSurface ? (
          <button
            type="button"
            className={cn(
              "coarse-hit-target inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border bg-surface-2 px-2.5 py-0.5 text-fg text-sub",
              FOCUS_RING,
            )}
            data-testid="availability-legend-lead"
            onClick={() => {
              cancelDraft();
              ensureDateVisible(todayDate);
              setPopover({ kind: "lead" });
            }}
          >
            <span className="inline-block h-3 w-3 rounded-tile border border-border-soft bg-lead-hatch" />
            {t("legend.lead")}
            {" · "}
            {t(lead.unit === "day" ? "lead.durationDays" : "lead.durationHours", {
              duration: lead.value,
            })}
            <span aria-hidden="true" className="text-fg-faint text-legend">
              ▾
            </span>
          </button>
        ) : null}
        <span data-testid="availability-legend-past">
          <span className="mr-1.5 inline-block h-3 w-3 rounded-tile border border-border-soft bg-past-wash align-text-top" />
          {t("legend.past")}
        </span>
        {readOnly ? null : (
          <Button
            type="button"
            size="sm"
            className="ml-auto"
            data-testid="availability-add-button"
            onClick={openQuickAdd}
          >
            {t("legend.add")}
          </Button>
        )}
      </div>
    </div>
  );
}
