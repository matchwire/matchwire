import { useCallback, useMemo, useState } from "react";
import { useFetcher } from "react-router";
import type { ReadFailed } from "./transport-failure";
import { useKeptRead } from "./use-kept-read";

/**
 * The read of a person's external calendar events for the week an
 * availability calendar shows (ADR-0169; design README §8, D-295, D-445). The
 * grid reports its visible window and each window is its own read, pulled
 * once and never persisted; the router reads it again behind every save on
 * the page.
 *
 * The page is never handed a failed answer as "no events" (`useKeptRead`),
 * and a week the server could not read from every live calendar is such an
 * answer — it is told like a read cut off on the way, its events left undrawn:
 *
 * - a week whose events never arrived, and whose read failed, is told in the
 *   calendar's status seat (`failed`), with the hand that reads it again;
 * - a week whose events arrived keeps them when a later re-read fails, and
 *   nothing is said — a save does not change what the person's calendar
 *   holds, so what is drawn is still what it answered for that week;
 * - while another week's first answer is on its way the seat keeps the face
 *   it last showed, so a line that stays down is told once and not once per
 *   week walked.
 *
 * An expired connection is said in the seat whatever the week (`expired`):
 * reading again does not mend it, reconnecting in settings does. The live
 * calendars' events stay drawn beside it; a person with no live calendar is
 * not read at all.
 *
 * The decision panel's 3-day grid carries the same answer inside its own
 * read and settles its seat with the same two functions below (D-447).
 */
export interface CalendarBusyRead {
  /** The failed answer the seat speaks for; a new identity is a failure heard again. */
  failure: ReadFailed | null;
  /** A read of the visible week is on its way. */
  reading: boolean;
  /** Reads the visible week again — the seat's one hand. */
  reload: () => void;
  /**
   * Where the focus goes when the hand's read arrived whole and the seat
   * left with it — a calendar that never says it is connected names its own place.
   */
  wholeFocus?: () => HTMLElement | null;
}

/** What the page hands its `AvailabilityCalendar`, spread as it is. */
export interface CalendarBusyOverlay {
  /** The status seat's state: the page's own, `readFailed` for an unread week, `expired` for a dead grant. */
  calendarStatus: "none" | "unconnected" | "connected" | "readFailed" | "expired";
  /** The live calendars' events are laid over the grid, so the legend names them. */
  calendarOverlaid: boolean;
  /** The visible week's events; empty until they arrive. */
  busyIntervals: { start: Date; end: Date }[];
  /** The grid's report of its visible window (UTC instants); absent when nothing is read. */
  onVisibleRangeChange: ((range: { from: string; to: string }) => void) | undefined;
  calendarRead: CalendarBusyRead | undefined;
}

/** The loader's calendar slice: presence only, never rows. */
export interface CalendarConnectionStatus {
  configured: boolean;
  /** A connection whose grant answers — the only calendars read. */
  live: boolean;
  /** A connection marked invalid; settings offers reconnection. */
  expired: boolean;
}

/** What a read of a person's external events answers beside the events. */
export interface BusyCompleteness {
  /** A live calendar did not answer this window: the events are not the whole calendar. */
  unread: boolean;
  /** A connection has expired, one this read found dead included. */
  expired: boolean;
}

type BusyAnswer = BusyCompleteness & { intervals: { start: string; end: string }[] };

/** What a calendar's status seat says of its external events' read. */
export type CalendarBusySeat = "connected" | "failed" | "expired";

/**
 * The seat's state, from the last answer every live calendar answered for
 * the window (`arrived`, kept through a later answer that was not whole) and
 * the failure spoken while none has: the one decision every calendar that
 * lays the events over its grid makes (D-445). `null` while neither stands —
 * nothing has been answered yet.
 */
export function settleCalendarBusy(
  arrived: Pick<BusyCompleteness, "expired"> | undefined,
  failure: ReadFailed | null,
  /** What the page's loader says: a connection is marked expired. */
  pageExpired: boolean,
): CalendarBusySeat | null {
  if (arrived !== undefined) return arrived.expired || pageExpired ? "expired" : "connected";
  return failure !== null ? "failed" : null;
}

/**
 * The seat's face and whether the legend names the events. Beside an expired
 * connection the events are named only while a live calendar's are drawn:
 * the grant a read found dead may have been the person's last.
 */
export function calendarBusyFace(
  shown: CalendarBusySeat,
  drawn: number,
): { calendarStatus: "connected" | "readFailed" | "expired"; calendarOverlaid: boolean } {
  return {
    calendarStatus: shown === "failed" ? "readFailed" : shown,
    calendarOverlaid: shown === "connected" || (shown === "expired" && drawn > 0),
  };
}

const NO_EVENTS: { start: Date; end: Date }[] = [];

export function useCalendarBusyRead(
  /** The wire that answers for the signed-in person. */
  route: "/api/availability-busy" | "/api/org-availability-busy",
  /** What the page's loader says: only a live connection's calendar is read. */
  calendar: CalendarConnectionStatus,
): CalendarBusyOverlay {
  const reads = calendar.configured && calendar.live;
  const [visible, setVisible] = useState<{ from: string; to: string } | null>(null);
  const onVisibleRangeChange = useCallback((range: { from: string; to: string }) => {
    setVisible((current) =>
      current !== null && current.from === range.from && current.to === range.to ? current : range,
    );
  }, []);

  const href =
    visible === null
      ? null
      : `${route}?from=${encodeURIComponent(visible.from)}&to=${encodeURIComponent(visible.to)}`;
  // One read per week: another week is another read, and keeps nothing of the last.
  const readKey = href ?? route;
  const fetcher = useFetcher<BusyAnswer | ReadFailed>({ key: readKey });
  const open = reads && href !== null;
  // A week a live calendar left unread is a failed answer, one per answer, so
  // a second unread answer to a press is heard again. A failed read passes
  // through as it came: `useKeptRead` tells it.
  const answer = fetcher.data;
  const heard = useMemo(
    () =>
      answer !== undefined && "unread" in answer && answer.unread
        ? ({ readFailed: true } satisfies ReadFailed)
        : answer,
    [answer],
  );
  const kept = useKeptRead<BusyAnswer>(
    { state: fetcher.state, data: heard },
    {
      readKey,
      open,
      read: open ? () => void fetcher.load(href) : null,
      // The status seat follows its own hand: it holds the focus targets.
      onReadAgain: () => {},
    },
  );

  const arrived = kept.data;
  // Events that arrived stay the week's answer through a failed re-read.
  const failure = arrived === undefined ? kept.failure : null;
  const settled = open ? settleCalendarBusy(arrived, failure, calendar.expired) : null;
  const [face, setFace] = useState<CalendarBusySeat>(calendar.expired ? "expired" : "connected");
  if (settled !== null && settled !== face) setFace(settled);

  const intervals = useMemo(
    () =>
      (arrived?.intervals ?? []).map((interval) => ({
        start: new Date(interval.start),
        end: new Date(interval.end),
      })),
    [arrived],
  );

  if (!reads) {
    // Nothing is laid over the grid of a person with no live connection,
    // whatever an earlier read left behind — a calendar disconnected on this
    // page.
    return {
      calendarStatus: !calendar.configured ? "none" : calendar.expired ? "expired" : "unconnected",
      calendarOverlaid: false,
      busyIntervals: NO_EVENTS,
      onVisibleRangeChange: undefined,
      calendarRead: undefined,
    };
  }
  return {
    ...calendarBusyFace(settled ?? face, intervals.length),
    busyIntervals: intervals,
    onVisibleRangeChange,
    calendarRead: { failure, reading: kept.reading, reload: kept.retry },
  };
}
