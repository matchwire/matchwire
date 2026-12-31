import { availabilityInterval, availabilityOccurrences, timeZoneSchema } from "@matchwire/schema";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { data, useLocation, useSearchParams } from "react-router";
import {
  AvailabilityCalendar,
  type CalendarInterview,
  TOOLBAR_RANGE_CLASSES,
  TOOLBAR_STEP_CLASSES,
} from "../components/availability-calendar";
import { settingsHref } from "../components/settings-params";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { cn } from "../components/ui/cn";
import { useKeptHand } from "../components/ui/kept-hand";
import { PageHeader } from "../components/ui/page-header";
import { PersonChip } from "../components/ui/person-chip";
import { Skeleton } from "../components/ui/skeleton";
import { getInstance } from "../i18n/i18next.server";
import {
  AVAILABILITY_DATE_PATTERN,
  AVAILABILITY_TIME_PATTERN,
  expandOccurrenceDates,
} from "../lib/availability-repeat";
import { useCalendarBusyRead } from "../lib/use-calendar-busy-read";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { useSendFailed } from "../lib/use-send-failed";
import { useInPageSave } from "../lib/use-in-page-save";
import {
  addCalendarDays,
  calendarWeekday,
  formatZonedDateRange,
  formatZonedTime,
  isCalendarDate,
  narrowWeekdayLabels,
  weekStartOf,
  zonedCalendarDate,
  zonedDateTimeToUtc,
} from "../lib/zoned-time";
import { requireFullStaff } from "../org.server";
import {
  addSlotsMergedForStaff,
  deleteSlotForStaff,
  loadStaffCalendarOverview,
  moveSlotForStaff,
} from "../staff-availability.server";
import type { Route } from "./+types/org-calendar";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { type TransportFailed, guardTransport } from "../lib/transport-failure";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * `/org/calendar` — the interviewer's availability as the SAME week grid the
 * candidate `/calendar` ships. Availability informs
 * the agent, so it has its own page outside settings.
 * Access is `requireFullStaff` (evaluators hold no interview availability —
 * EE10; the typed 403). Slots stay discrete real instants; the weekly repeat
 * is expansion material only, unfolded server-side through the shared
 * `availability-repeat` lib. The person's own CONFIRMED interviews overlay
 * read-only; the team view lists the non-evaluator members' confirmed
 * interviews — never anyone's availability (E18 symmetric non-disclosure).
 * No lead-time surface exists here (a candidate concept). The viewer's OWN
 * Google busy overlay rides the mine view only (ADR-0169 — ink-tint
 * display-only bands over `api/org-availability-busy`; the team view reads
 * nobody's calendar), and the time zone's home stays the settings modal's
 * account tab: this page only consumes the saved zone.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const overview = await loadStaffCalendarOverview(
    { organizationId: session.organizationId },
    session.personId,
  );
  return { metaTitle: t("staffAvailability:metaTitle"), ...overview };
}

const DATE_PATTERN = AVAILABILITY_DATE_PATTERN;
const TIME_PATTERN = AVAILABILITY_TIME_PATTERN;
/** The nav horizon: this week through 12 weeks out (the grid component's own ceiling, mirrored for the team view). */
const HORIZON_DAYS = 12 * 7;

/**
 * The client posts its EFFECTIVE zone (saved || device) with every
 * zone-interpreted action — the server cannot know the device zone, and
 * instants must be computed server-side (never trusted from the form).
 */
function parsePostedTimeZone(value: FormDataEntryValue | null): string | null {
  const parsed = timeZoneSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export async function action({ request, context: routerContext }: Route.ActionArgs) {
  const session = await requireFullStaff(request, routerContext);
  const { t } = getInstance(routerContext);
  const form = await request.formData();
  const intent = form.get("_action");

  if (intent === "add-slots") {
    const date = form.get("date");
    const start = form.get("start");
    const end = form.get("end");
    const timeZone = parsePostedTimeZone(form.get("timeZone"));
    if (
      typeof date !== "string" ||
      typeof start !== "string" ||
      typeof end !== "string" ||
      !DATE_PATTERN.test(date) ||
      // Refuse impossible calendar days before Date.UTC rolls them over.
      !isCalendarDate(date) ||
      !TIME_PATTERN.test(start) ||
      !TIME_PATTERN.test(end) ||
      timeZone === null
    ) {
      return data({ error: t("availability:errors.invalidInput") }, { status: 400 });
    }

    // The server unfolds the repeat (the candidate action's shared expansion
    // — anchor weekday force-unioned, until clamped to +84d); nothing
    // recurring is ever stored, and instants are never trusted from the form.
    const expansion = expandOccurrenceDates({
      date,
      repeating: form.get("repeat") !== null,
      weekdays: form.get("weekdays"),
      until: form.get("until"),
    });
    if (!expansion.ok) {
      const message =
        expansion.refused === "invalid_input"
          ? t("availability:errors.invalidInput")
          : t("availability:errors.tooManyOccurrences");
      return data({ error: message }, { status: 400 });
    }

    const intervals = availabilityOccurrences(expansion.dates, start, end, timeZone);
    if (intervals === null) {
      return data({ error: t("availability:errors.missingTime") }, { status: 400 });
    }
    const result = await addSlotsMergedForStaff({ personId: session.personId, intervals });
    if ("refused" in result) {
      const message =
        result.refused === "invalid_interval"
          ? t("availability:errors.invalidInterval")
          : result.refused === "invalid_batch"
            ? t("availability:errors.tooManyOccurrences")
            : t("availability:errors.notFound");
      return data({ error: message }, { status: 400 });
    }
    return { ok: true as const, done: "add-slots" as const, addedCount: result.addedCount };
  }

  if (intent === "move-slot") {
    const slotId = form.get("slotId");
    const date = form.get("date");
    const start = form.get("start");
    const end = form.get("end");
    const timeZone = parsePostedTimeZone(form.get("timeZone"));
    if (
      typeof slotId !== "string" ||
      slotId === "" ||
      typeof date !== "string" ||
      typeof start !== "string" ||
      typeof end !== "string" ||
      !DATE_PATTERN.test(date) ||
      !isCalendarDate(date) ||
      !TIME_PATTERN.test(start) ||
      !TIME_PATTERN.test(end) ||
      timeZone === null
    ) {
      return data({ error: t("availability:errors.invalidInput") }, { status: 400 });
    }
    const interval = availabilityInterval(date, start, end, timeZone);
    if (interval === null) {
      return data({ error: t("availability:errors.missingTime") }, { status: 400 });
    }
    const result = await moveSlotForStaff({
      personId: session.personId,
      slotId,
      ...interval,
    });
    if ("refused" in result) {
      const message =
        result.refused === "invalid_interval"
          ? t("availability:errors.invalidInterval")
          : t("availability:errors.notFound");
      return data({ error: message }, { status: 400 });
    }
    return { ok: true as const, done: "move" as const };
  }

  if (intent === "delete-slot") {
    const slotId = form.get("slotId");
    if (typeof slotId !== "string" || slotId === "") {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await deleteSlotForStaff({ personId: session.personId, slotId });
    if ("refused" in result) {
      return data({ error: t("availability:errors.notFound") }, { status: 400 });
    }
    return { ok: true as const, done: "delete" as const };
  }

  // `save-lead-time` lands here on purpose: short notice is a candidate concept
  // and the staff surface accepts no such write.
  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

type SaveData =
  | { error: string }
  | {
      ok: true;
      done: "add-slots" | "delete" | "move";
      addedCount?: number;
    };

function successMessage(
  t: ReturnType<typeof useTranslation>["t"],
  actionData: { ok: true; done: string; addedCount?: number },
): string {
  switch (actionData.done) {
    case "add-slots": {
      const added = actionData.addedCount ?? 0;
      if (added === 0) return t("availability:toast.alreadyCovered");
      if (added === 1) return t("availability:toast.added");
      return t("availability:toast.addedCount", { added });
    }
    case "delete":
      return t("availability:toast.deleted");
    default:
      return t("availability:toast.moved");
  }
}

/** Post-hydration flag: SSR shows the frame's skeleton; the calendar (which measures its viewport) mounts on the client only. */
function useHydrated(): boolean {
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    setHydrated(true);
  }, []);
  return hydrated;
}

export default function OrgCalendarPage({ loaderData }: Route.ComponentProps) {
  const { t, i18n } = useTranslation("staffAvailability");
  const hydrated = useHydrated();
  // Every write submits on the page's one fetcher rail (§1-6): the
  // completion toast confirms and the router's default revalidation
  // refreshes the calendar.
  const {
    data: saveData,
    busy,
    submitPayload,
    retry,
  } = useInPageSave<SaveData | TransportFailed>((saved) =>
    "ok" in saved ? { title: successMessage(t, saved), dedupeKey: "org-calendar-saved" } : null,
  );
  const errorText = saveData !== undefined && "error" in saveData ? saveData.error : null;
  // A send cut off before the verdict stays on this grid (D-248).
  const sendFailed = useSendFailed(saveData);

  // The server cannot know the device zone — with no saved zone the SSR and
  // hydration passes render the hook's "UTC" fallback and the client value
  // wins on the post-hydration re-render.
  const deviceTimeZone = useDeviceTimeZone();
  const effectiveTimeZone = loaderData.timeZone ?? deviceTimeZone;
  const slots = loaderData.slots.map((slot) => ({
    ...slot,
    startsAt: new Date(slot.startsAt),
    endsAt: new Date(slot.endsAt),
  }));
  // The staff member's confirmed interviews, labeled by job and candidate
  // (R3b): read-only bands on the grid.
  const interviews: CalendarInterview[] = loaderData.interviews.map((entry) => ({
    id: entry.id,
    startsAt: new Date(entry.startsAt),
    endsAt: entry.endsAt === null ? null : new Date(entry.endsAt),
    status: "confirmed" as const,
    label: t("blocks.interview", {
      // An agreement seat's interview names no job: the label says "agreed terms" (ADR-0229).
      jobTitle: entry.jobTitle ?? t("messages:thread.topicAgreedTerms"),
      candidateName: entry.candidateName,
    }),
    // A narrow block says who the interview is with (D-318).
    shortLabel: entry.candidateName,
  }));

  // Personal and team views share the same week, so switching between them
  // keeps the visible week (R6). Until a step moves it, the grid opens its own
  // window (today on the 3-day grid, D-450), which always lies in this week,
  // so the team table shows this week.
  const [view, setView] = useState<"mine" | "team">("mine");
  const [visStart, setVisStart] = useState<number | undefined>(undefined);

  // The toolbar's calendar status (ADR-0169): dark renders nothing,
  // and the links open the settings modal's connections tab over THIS page.
  const { pathname } = useLocation();
  const [searchParams] = useSearchParams();
  const settingsConnectionsHref = settingsHref(pathname, searchParams, "connections");

  // The external events over the grid (ADR-0169, the candidate calendar's
  // wiring): one read per visible week, kept through a failed re-read and
  // told in the status area (D-295, D-445). Personal view only — the team view reads
  // nobody's calendar (R7).
  const calendarOverlay = useCalendarBusyRead("/api/org-availability-busy", loaderData.calendar);

  const viewToggle = (
    // biome-ignore lint/a11y/useSemanticElements: <fieldset>/<legend> would render a visible caption; the toggle row uses the role="group" + aria-label contract (the rewrite-parts precedent).
    <span role="group" aria-label={t("view.label")} className="inline-flex gap-1.5">
      {(["mine", "team"] as const).map((key) => (
        <Button
          key={key}
          type="button"
          size="sm"
          aria-pressed={view === key}
          data-testid={`org-calendar-view-${key}`}
          className={cn(
            view === key ? "border-wire bg-wire-tint font-semibold text-wire-text" : undefined,
          )}
          onClick={() => setView(key)}
        >
          {t(key === "mine" ? "view.mine" : "view.team")}
        </Button>
      ))}
    </span>
  );

  return (
    <main className="mx-auto w-full max-w-shell p-6" data-testid="org-calendar">
      {/* Schedule grid: same single column as the candidate calendar, without a rail. */}
      <div className="mx-auto w-full max-w-shell">
        <PageHeader
          className="mb-4"
          title={t("title")}
          description={view === "team" ? t("sub.team") : t("sub.mine")}
        />
        {errorText !== null ? (
          <Banner variant="error" data-testid="availability-error">
            {errorText}
          </Banner>
        ) : null}
        {sendFailed !== null ? (
          <SendFailedBanner retry={sendFailed === "own" ? { send: retry, busy } : undefined} />
        ) : null}

        <section className="mb-3 rounded-card border border-border-soft bg-surface p-5 shadow-card">
          <p className="m-0 mb-3 text-fg-faint text-sub" data-testid="org-calendar-note">
            {view === "team" ? t("note.team") : t("note.mine")}
          </p>

          {!hydrated ? (
            // Pre-hydration placeholder: the frame's skeleton — toolbar, grid,
            // legend — so the surface never flashes an unrelated layout while
            // the calendar waits to measure its viewport on the client.
            <div data-testid="availability-skeleton">
              {/* The toolbar's narrow face (D-234 (3)): steps wear their
                  words' width, the row wraps, and below `sm` the range takes
                  the first line — so hydration swaps it in place at 390. */}
              <div className="mb-3.5 flex flex-wrap items-center gap-2.5">
                <Skeleton className="h-control w-16 shrink-0" />
                <Skeleton className="h-control w-availability-range shrink-0 max-sm:order-first max-sm:basis-full" />
                <Skeleton className="h-control w-16 shrink-0" />
                <Skeleton className="ml-auto h-4 w-52" />
              </div>
              <div className="pb-1.5">
                <Skeleton className="h-5 w-full" />
              </div>
              <Skeleton className="h-availability-viewport w-full rounded-card" />
              <div className="mt-2.5 flex items-center gap-3.5 border-border-soft border-t pt-3">
                <Skeleton className="h-5 w-28" />
                <Skeleton className="h-5 w-28" />
                <Skeleton className="ml-auto h-control w-40" />
              </div>
            </div>
          ) : view === "mine" ? (
            <AvailabilityCalendar
              slots={slots}
              interviews={interviews}
              timeZone={effectiveTimeZone}
              locale={i18n.language}
              leadTime={null}
              leadSurface={false}
              proposedLegend={false}
              busy={busy}
              submitPayload={submitPayload}
              toolbarExtra={viewToggle}
              visStart={visStart}
              onVisStartChange={setVisStart}
              settingsConnectionsHref={settingsConnectionsHref}
              {...calendarOverlay}
            />
          ) : (
            <TeamView
              members={loaderData.team.members}
              interviews={loaderData.team.interviews}
              timeZone={effectiveTimeZone}
              locale={i18n.language}
              visStart={visStart ?? 0}
              onVisStartChange={setVisStart}
              toggle={viewToggle}
            />
          )}
        </section>
      </div>
    </main>
  );
}

/**
 * The team view (R6): non-evaluator members × the visible week, CONFIRMED
 * interviews only — availability appears in no form here (the slots are each
 * member's own material; E18). The week nav mirrors the grid toolbar and
 * writes the SAME lifted week state.
 */
function TeamView({
  members,
  interviews,
  timeZone,
  locale,
  visStart,
  onVisStartChange,
  toggle,
}: {
  members: { personId: string; name: string; avatarUrl: string | null }[];
  interviews: {
    personId: string;
    id: string;
    startsAt: string | Date;
    endsAt: string | Date | null;
    /** Null on an agreement seat — rendered as "agreed terms". */
    jobTitle: string | null;
    candidateName: string;
  }[];
  timeZone: string;
  locale: string;
  visStart: number;
  onVisStartChange: (visStart: number) => void;
  toggle: ReactNode;
}) {
  const { t } = useTranslation("staffAvailability");
  const [now] = useState(() => new Date());
  const mondayDate = zonedCalendarDate(weekStartOf(now, timeZone), timeZone);
  // The table is always the full week CONTAINING the grid's window (a narrow
  // 3-day grid window snaps to its week here).
  const weekOffset = Math.floor(visStart / 7) * 7;
  const days = Array.from({ length: 7 }, (_, i) => addCalendarDays(mondayDate, weekOffset + i));
  const weekdayLabels = narrowWeekdayLabels(locale);
  const rangeStart = zonedDateTimeToUtc(days[0] ?? mondayDate, "00:00", timeZone);
  const rangeEnd = zonedDateTimeToUtc(days[6] ?? mondayDate, "00:00", timeZone);

  // As the availability calendar's steps: the step pressed into the edge
  // keeps the focus (D-395's shape).
  const { kept: keptStep, keep: keepStep, release: releaseStep } = useKeptHand<"prev" | "next">();
  const moveWeek = (direction: -1 | 1) => {
    const next = Math.max(0, Math.min(weekOffset + direction * 7, HORIZON_DAYS));
    if (next !== visStart) onVisStartChange(next);
  };

  return (
    <div data-testid="org-calendar-team">
      <div className="mb-3.5 flex flex-wrap items-center gap-2.5">
        {/* Glyph and word, as the availability calendar's step, with the same
            narrow face: the row wraps, the range takes the first line below
            `sm` (D-234 (3), §12). */}
        <Button
          type="button"
          size="sm"
          className={TOOLBAR_STEP_CLASSES}
          disabled={weekOffset === 0}
          keepsFocus={keptStep === "prev"}
          data-testid="org-calendar-team-prev"
          onClick={(event) => {
            keepStep("prev", event.currentTarget);
            moveWeek(-1);
          }}
          onBlur={(event) => releaseStep("prev", event.currentTarget)}
        >
          <span aria-hidden="true">‹</span>
          {t("availability:toolbar.prev")}
        </Button>
        <span className={TOOLBAR_RANGE_CLASSES} data-testid="org-calendar-team-range">
          {formatZonedDateRange(
            rangeStart,
            rangeEnd,
            timeZone,
            locale,
            t("profile:editor.period.rangeSeparator"),
          )}
        </span>
        <Button
          type="button"
          size="sm"
          className={TOOLBAR_STEP_CLASSES}
          disabled={weekOffset >= HORIZON_DAYS}
          keepsFocus={keptStep === "next"}
          data-testid="org-calendar-team-next"
          onClick={(event) => {
            keepStep("next", event.currentTarget);
            moveWeek(1);
          }}
          onBlur={(event) => releaseStep("next", event.currentTarget)}
        >
          {t("availability:toolbar.next")}
          <span aria-hidden="true">›</span>
        </Button>
        {toggle}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-meta" data-testid="org-calendar-team-table">
          <thead>
            <tr>
              <th className="border-border-soft border-b px-2 py-1.5 text-left font-semibold">
                {t("team.memberHeader")}
              </th>
              {days.map((date) => (
                <th
                  key={date}
                  className="border-border-soft border-b px-2 py-1.5 text-left font-semibold"
                >
                  {`${weekdayLabels[calendarWeekday(date)]} ${Number(date.slice(5, 7))}/${Number(date.slice(8))}`}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {members.map((member) => (
              <tr key={member.personId} data-testid={`org-calendar-team-row-${member.personId}`}>
                <td className="border-border-soft border-b px-2 py-1.5 text-fg">
                  {/* A table shrinks a column to its narrowest content: the row head keeps one line (D-310). */}
                  <PersonChip
                    name={member.name}
                    avatarUrl={member.avatarUrl}
                    className="whitespace-nowrap"
                  />
                </td>
                {days.map((date) => {
                  const entries = interviews.filter(
                    (entry) =>
                      entry.personId === member.personId &&
                      zonedCalendarDate(new Date(entry.startsAt), timeZone) === date,
                  );
                  return (
                    <td
                      key={date}
                      className={cn(
                        "border-border-soft border-b px-2 py-1.5",
                        entries.length === 0 ? "text-fg-faint" : "text-fg",
                      )}
                    >
                      {entries.length === 0
                        ? "—"
                        : entries
                            .map((entry) =>
                              t("team.entry", {
                                time: formatZonedTime(new Date(entry.startsAt), timeZone),
                                jobTitle: entry.jobTitle ?? t("messages:thread.topicAgreedTerms"),
                                candidateName: entry.candidateName,
                              }),
                            )
                            .join(" / ")}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// The staff settings modal opens over this route: a `?settings=`-only URL
// move (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
