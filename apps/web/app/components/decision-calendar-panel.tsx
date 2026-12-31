import type { EmployerScheduleDecision } from "@matchwire/schema";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useFetcher, useLocation, useSearchParams } from "react-router";
import type { ReadFailed } from "../lib/transport-failure";
import {
  type CalendarBusySeat,
  calendarBusyFace,
  settleCalendarBusy,
} from "../lib/use-calendar-busy-read";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { useKeptRead } from "../lib/use-kept-read";
import { formatSlotLabel, zonedCalendarDate } from "../lib/zoned-time";
import { AvailabilityCalendar, type CalendarInterview } from "./availability-calendar";
import { EmployerDecisionActions, useEmployerDecideSubmission } from "./employer-decision-card";
import type { loader as windowLoader } from "../routes/org-calendar-window";
import { usePendingGrace } from "./panel-latency";
import { settingsHref } from "./settings-params";
import { Spinner } from "./ui/icons";
import { resolveOverlayOpenFocusTarget } from "./ui/overlay-open-focus";
import { ReadFailedBanner } from "./ui/read-failed-banner";
import { SlideOver, SlideOverContent, SlideOverHeader, SlideOverTitle } from "./ui/slide-over";

/**
 * Opening the calendar from a schedule card adds a second SlideOver
 * stacked over whatever is judging — the list, or the decision panel — the
 * `JobReferenceHost` posture. Expand opens `/org/calendar`.
 * Body: the agreed slot in one line, the card's own deciding verbs
 * (confirm the slot or propose new times via the same `/org/decisions` post), then the
 * interviewer's 3-day grid centered on the agreed slot's day — own
 * availability, own Google busy, own confirmed interviews, with the agreed
 * slot(s) outlined — read-only, and a note that the calendar page is where
 * availability is edited. Data rides the `/org/calendar/window` wire.
 *
 * A read that never reached the server's answer arrives as `ReadFailed`
 * (the wire's `clientLoader`) and is said where the grid goes, with the one
 * hand that reads again (D-295): the agreed line, the deciding verbs and the
 * note are drawn whatever the read did. A grid already shown stays, and the
 * Banner is then shown in the header beside Close, pinned
 * wherever the body is scrolled (D-334); the panel reads on while closed
 * without ever being handed the failure as its grid (`useKeptRead`).
 *
 * The Google events laid over the grid are the viewer's whole calendar or
 * are told not to be (D-447): the grid's toolbar seat says a window a live
 * calendar did not answer — its events undrawn, with the hand that reads the
 * panel again — and an expired connection, beside the live calendars'
 * events, with Settings over the current page. A successful read needs no
 * status message because each event identifies its source.
 *
 * The grid steps 3 days at a time, and the panel reads the days it is
 * stepped to (D-448): the opening read stands while the 3 days fit in it,
 * and 3 days outside it are a read of their own, of exactly those days,
 * that keeps nothing of the last — events, the whole answer and the
 * failure alike. While it is on its way the grid, the toolbar and the
 * pressed step stay where they are, its columns are drawn empty under
 * `aria-busy`, past the latency budget a spinner turns beside Next, and the
 * seat keeps the face it last showed — a line that stays down is said once,
 * not once per step (the calendars' week walk, D-445). A step read cut off
 * on the way is the header's Banner, the grid left in place (D-334).
 *
 * The body is a stacking context of its own (`isolate`): the grid's blocks
 * carry ranks above the header band's, and scrolled up they pass under the
 * band and its notice instead of covering Expand.
 */

type WindowData = Awaited<ReturnType<typeof windowLoader>>;

/**
 * What the card hands the host besides the decision: the card's own
 * out-of-turn state rides along, so the stacked panel disables the same
 * deciding verbs the card does. Looking is free; deciding is the
 * addressee's — the host never re-derives whose turn it is.
 */
interface DecisionCalendarOpenOptions {
  disabled: boolean;
}

export type DecisionCalendarOpener = (
  decision: EmployerScheduleDecision,
  options: DecisionCalendarOpenOptions,
) => void;

const DecisionCalendarContext = createContext<DecisionCalendarOpener | null>(null);

/** The surface's calendar opener, or null (the card falls back to the calendar page). */
export function useDecisionCalendar(): DecisionCalendarOpener | null {
  return useContext(DecisionCalendarContext);
}

/** The host side: owns the open decision and mounts the panel next to its body. */
export function DecisionCalendarHost({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<{
    decision: EmployerScheduleDecision;
    disabled: boolean;
  } | null>(null);
  const [open, setOpen] = useState(false);
  const openerRef = useRef<HTMLElement | null>(null);
  const openCalendar = useCallback<DecisionCalendarOpener>((next, { disabled }) => {
    // The opener is captured at call time: Radix has no Trigger here, so
    // the close returns focus through onCloseAutoFocus (the list panel's
    // own pattern).
    openerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setTarget({ decision: next, disabled });
    setOpen(true);
  }, []);
  return (
    <DecisionCalendarContext.Provider value={openCalendar}>
      {children}
      {target !== null ? (
        <DecisionCalendarPanel
          decision={target.decision}
          disabled={target.disabled}
          open={open}
          onOpenChange={setOpen}
          openerRef={openerRef}
        />
      ) : null}
    </DecisionCalendarContext.Provider>
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_MARGIN_DAYS = 2;

/** The 3 days the grid shows, as it reports them (UTC instants), under the read they belong to. */
interface ShownDays {
  baseKey: string;
  from: string;
  to: string;
  /** The days the grid first showed in this opening. */
  first: { from: string; to: string };
}

function DecisionCalendarPanel({
  decision,
  disabled,
  open,
  onOpenChange,
  openerRef,
}: {
  decision: EmployerScheduleDecision;
  disabled: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  openerRef: { current: HTMLElement | null };
}) {
  const { t, i18n } = useTranslation("staffDecisions");
  const { t: tAvailability } = useTranslation("staffAvailability");
  const deviceTimeZone = useDeviceTimeZone();
  const firstSlot = decision.slots[0];
  const anchor = firstSlot === undefined ? null : new Date(firstSlot.startsAt);
  // A superset of the 3 columns whichever zone the server answers in.
  const windowFrom =
    anchor === null ? null : new Date(anchor.getTime() - WINDOW_MARGIN_DAYS * DAY_MS);
  const windowTo =
    anchor === null ? null : new Date(anchor.getTime() + WINDOW_MARGIN_DAYS * DAY_MS);
  const baseKey = `decision-calendar:${decision.ref}:${firstSlot?.slotId ?? "none"}`;
  // The days the grid shows while the panel is open, and the first days it
  // showed in this opening — the opening read's own. A closed panel lets them
  // go: its grid is gone, and the next opening starts from the opening read.
  const [shown, setShown] = useState<ShownDays | null>(null);
  if (!open && shown !== null) setShown(null);
  const days = open && shown?.baseKey === baseKey ? shown : null;
  const onVisibleRangeChange = useCallback(
    (range: { from: string; to: string }) =>
      setShown((last) =>
        last !== null && last.baseKey === baseKey
          ? last.from === range.from && last.to === range.to
            ? last
            : { ...last, ...range }
          : { baseKey, ...range, first: range },
      ),
    [baseKey],
  );
  // The first days and days that fit in the opening read are read by it;
  // days outside it are read exactly, each 3 days a read of their own.
  const stepped =
    days !== null &&
    windowFrom !== null &&
    windowTo !== null &&
    (days.from !== days.first.from || days.to !== days.first.to) &&
    (Date.parse(days.from) < windowFrom.getTime() || Date.parse(days.to) > windowTo.getTime());
  const readKey = stepped ? `${baseKey}:${days.from}:${days.to}` : baseKey;
  const readFrom = stepped ? days.from : windowFrom?.toISOString();
  const readTo = stepped ? days.to : windowTo?.toISOString();
  const fetcher = useFetcher<WindowData | ReadFailed>({ key: readKey });
  const contentRef = useRef<HTMLDivElement | null>(null);
  const windowHref =
    readFrom === undefined || readTo === undefined
      ? null
      : `/org/calendar/window?from=${encodeURIComponent(readFrom)}&to=${encodeURIComponent(readTo)}`;
  const read = useKeptRead<WindowData>(fetcher, {
    readKey,
    open,
    read: windowHref === null ? null : () => void fetcher.load(windowHref),
    // Restore focus to Close unless the user moved it (D-245).
    onReadAgain: () => {
      const panel = contentRef.current;
      if (panel === null) return;
      const focused = document.activeElement;
      if (focused !== null && focused !== document.body && focused !== panel) return;
      resolveOverlayOpenFocusTarget(panel).focus({ preventScroll: true });
    },
  });
  const pendingOverdue = usePendingGrace(open && read.pending, readKey);
  const decide = useEmployerDecideSubmission({
    onOk: () => onOpenChange(false),
  });
  const data = read.data;
  // Once drawn in this opening the grid stays through a step's read — its
  // place, its toolbar and the pressed step's focus with it.
  const gridShown = data !== undefined || days !== null;
  // The events drawn are the last answer every live calendar gave this read
  // (D-445): a later answer that is not whole leaves them drawn and says
  // nothing — a decision taken does not change the person's calendar.
  // Another card's read keeps nothing of this one's.
  const [whole, setWhole] = useState<{ readKey: string; answer: WindowData } | null>(null);
  let wholeAnswer = whole?.readKey === readKey ? whole.answer : undefined;
  if (data !== undefined && !data.unread && data !== wholeAnswer) {
    wholeAnswer = data;
    setWhole({ readKey, answer: data });
  }
  // Each answer that is not whole is a failure of its own, so the seat's hand
  // hears its press answered; a read cut off on the way is the one the
  // panel's Banner tells (D-295), the clock's left silent as it is there.
  const unread = useMemo(
    () => (data?.unread === true ? ({ readFailed: true } satisfies ReadFailed) : null),
    [data],
  );
  const notWhole = read.failure ?? unread;
  const settled =
    data === undefined
      ? null
      : // An expiry the latest answer found turns the seat over the kept events to it, whole or not.
        settleCalendarBusy(wholeAnswer, wholeAnswer === undefined ? notWhole : null, data.expired);
  // Until the stepped-to days first answer, the seat keeps the face it last showed.
  const [lastSeat, setLastSeat] = useState<CalendarBusySeat>("connected");
  if (settled !== null && settled !== lastSeat) setLastSeat(settled);
  const seat = settled ?? (gridShown ? lastSeat : null);
  // A complete read needs no connection status.
  const calendarStatus =
    seat === null || seat === "connected" ? "none" : calendarBusyFace(seat, 0).calendarStatus;
  const wholeFocus = useCallback(
    () => (contentRef.current === null ? null : resolveOverlayOpenFocusTarget(contentRef.current)),
    [],
  );
  const { pathname } = useLocation();
  const [searchParams] = useSearchParams();
  // The grid keeps the zone it was drawn in while a step's read is on its way.
  const [drawnZone, setDrawnZone] = useState<string | null>(null);
  if (data !== undefined && data.timeZone !== drawnZone) setDrawnZone(data.timeZone);
  const timeZone = data?.timeZone ?? (gridShown ? drawnZone : null) ?? deviceTimeZone;
  const slotLabel = (slot: EmployerScheduleDecision["slots"][number]) =>
    formatSlotLabel(
      new Date(slot.startsAt),
      slot.endsAt === null ? null : new Date(slot.endsAt),
      timeZone,
      i18n.language,
      t("profile:editor.period.rangeSeparator"),
    );
  const interviews: CalendarInterview[] = (data?.interviews ?? []).map((entry) => ({
    id: entry.id,
    startsAt: new Date(entry.startsAt),
    endsAt: entry.endsAt === null ? null : new Date(entry.endsAt),
    status: "confirmed" as const,
    label: tAvailability("blocks.interview", {
      jobTitle: entry.jobTitle,
      candidateName: entry.candidateName,
    }),
    // A narrow block says who the interview is with (D-318).
    shortLabel: entry.candidateName,
  }));
  const readFailed =
    read.failure === null ? null : (
      <ReadFailedBanner
        failure={read.failure}
        retry={read.retry}
        busy={read.reading}
        data-testid="decision-calendar-read-failed"
      />
    );
  return (
    <SlideOver open={open} onOpenChange={onOpenChange}>
      <SlideOverContent
        ref={contentRef}
        aria-describedby={undefined}
        data-testid="decision-calendar-panel"
        onCloseAutoFocus={(event) => {
          const opener = openerRef.current;
          if (opener?.isConnected && opener !== document.body) {
            event.preventDefault();
            opener.focus();
          }
        }}
      >
        <SlideOverHeader expandHref="/org/calendar" notice={gridShown ? readFailed : null}>
          <SlideOverTitle data-testid="decision-calendar-title">
            {t("calendar.title")}
          </SlideOverTitle>
        </SlideOverHeader>
        <div
          className="isolate flex flex-col gap-4 p-6"
          aria-busy={read.pending}
          data-testid="decision-calendar-body"
        >
          <div data-testid="decision-calendar-head">
            <p className="m-0 text-body text-fg" data-testid="decision-calendar-agreed">
              {t("calendar.agreed", {
                slots: decision.slots.map(slotLabel).join(t("calendar.slotJoin")),
              })}
            </p>
            {disabled ? (
              <p
                className="m-0 mt-2 text-fg-faint text-sub"
                data-testid="decision-calendar-not-mine"
              >
                {t("card.notMine")}
              </p>
            ) : null}
            <EmployerDecisionActions decision={decision} decide={decide} disabled={disabled} />
          </div>
          {gridShown ? null : readFailed}
          {!gridShown ? (
            pendingOverdue ? (
              <p
                className="m-0 flex items-center gap-2 text-body text-fg-muted"
                data-testid="panel-pending"
              >
                <Spinner />
              </p>
            ) : null
          ) : anchor === null ? null : (
            <AvailabilityCalendar
              slots={(data?.slots ?? []).map((slot) => ({
                ...slot,
                startsAt: new Date(slot.startsAt),
                endsAt: new Date(slot.endsAt),
              }))}
              interviews={interviews}
              timeZone={timeZone}
              locale={i18n.language}
              leadTime={null}
              busy={false}
              submitPayload={() => false}
              busyIntervals={(wholeAnswer?.busy ?? []).map((interval) => ({
                start: new Date(interval.start),
                end: new Date(interval.end),
              }))}
              calendarStatus={calendarStatus}
              // Google events identify themselves, so keep the three existing legend
              // entries (D-284).
              calendarOverlaid={false}
              settingsConnectionsHref={settingsHref(pathname, searchParams, "connections")}
              calendarRead={{
                failure: seat === "failed" ? notWhole : null,
                reading: read.reading,
                reload: read.retry,
                wholeFocus,
              }}
              leadSurface={false}
              proposedLegend={false}
              onVisibleRangeChange={onVisibleRangeChange}
              toolbarExtra={
                data === undefined && pendingOverdue ? (
                  <span
                    className="inline-flex items-center text-fg-muted"
                    data-testid="decision-calendar-step-pending"
                  >
                    <Spinner />
                  </span>
                ) : null
              }
              visibleDays={3}
              anchorDate={zonedCalendarDate(anchor, timeZone)}
              readOnly
              highlight={decision.slots.map((slot) => ({
                id: slot.slotId,
                start: new Date(slot.startsAt),
                end: slot.endsAt === null ? null : new Date(slot.endsAt),
              }))}
            />
          )}
          <p className="m-0 text-fg-faint text-sub" data-testid="decision-calendar-note">
            {t("calendar.note")}
          </p>
        </div>
      </SlideOverContent>
    </SlideOver>
  );
}
