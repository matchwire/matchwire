import {
  availabilityInterval,
  availabilityOccurrences,
  interviewLeadTimeSchema,
  timeZoneSchema,
} from "@matchwire/schema";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { data, useLocation, useSearchParams } from "react-router";
import {
  addSlotsMergedForPerson,
  deleteSlotForPerson,
  loadAvailabilityOverview,
  moveSlotForPerson,
  saveLeadTimeForPerson,
} from "../availability.server";
import { AvailabilityCalendar } from "../components/availability-calendar";
import { settingsHref } from "../components/settings-params";
import { Banner } from "../components/ui/banner";
import { PageHeader } from "../components/ui/page-header";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { Skeleton } from "../components/ui/skeleton";
import { getInstance } from "../i18n/i18next.server";
import {
  AVAILABILITY_DATE_PATTERN,
  AVAILABILITY_TIME_PATTERN,
  expandOccurrenceDates,
} from "../lib/availability-repeat";
import { useCalendarBusyRead } from "../lib/use-calendar-busy-read";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { type TransportFailed, guardTransport } from "../lib/transport-failure";
import { useInPageSave } from "../lib/use-in-page-save";
import { useSendFailed } from "../lib/use-send-failed";
import { isCalendarDate } from "../lib/zoned-time";
import { requireCandidateSession } from "../session.server";
import type { Route } from "./+types/calendar";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * The candidate's real availability as a week calendar. Slots stay discrete real-time intervals — the weekly repeat is
 * EXPANSION MATERIAL only, unfolded server-side in this action; nothing
 * recurring is ever stored. Slots are private filtering material;
 * counterparts see only replies to proposed interview times. Interviews
 * render display-only; the short-notice rule blocks acceptance but still allows
 * registration.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(context);
  const overview = await loadAvailabilityOverview(session.personId);
  return { metaTitle: t("availability:metaTitle"), ...overview };
}

const DATE_PATTERN = AVAILABILITY_DATE_PATTERN;
const TIME_PATTERN = AVAILABILITY_TIME_PATTERN;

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
  const session = await requireCandidateSession(request);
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
    const result = await addSlotsMergedForPerson({ personId: session.personId, intervals });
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
    const result = await moveSlotForPerson({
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
    const result = await deleteSlotForPerson({ personId: session.personId, slotId });
    if ("refused" in result) {
      return data({ error: t("availability:errors.notFound") }, { status: 400 });
    }
    return { ok: true as const, done: "delete" as const };
  }

  if (intent === "save-lead-time") {
    const rawValue = form.get("value");
    if (typeof rawValue !== "string" || !/^\d+$/.test(rawValue)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const parsed = interviewLeadTimeSchema.safeParse({
      value: Number(rawValue),
      unit: form.get("unit"),
    });
    if (!parsed.success) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await saveLeadTimeForPerson({
      personId: session.personId,
      leadTime: parsed.data,
    });
    if ("refused" in result) {
      return data({ error: t("availability:errors.notFound") }, { status: 400 });
    }
    return { ok: true as const, done: "save-lead-time" as const };
  }

  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

type SaveData =
  | { error: string }
  | {
      ok: true;
      done: "add-slots" | "delete" | "move" | "save-lead-time";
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
    case "move":
      return t("availability:toast.moved");
    default:
      return t("availability:toast.leadSaved");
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

export default function AvailabilityPanel({ loaderData }: Route.ComponentProps) {
  const { t, i18n } = useTranslation("availability");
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
    "ok" in saved ? { title: successMessage(t, saved), dedupeKey: "availability-saved" } : null,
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
  // The popover's one door (D-139) rides the loader's `roomHref`; the
  // calendar shows the interview and carries no hand.
  const interviews = loaderData.interviews.map((interview) => ({
    ...interview,
    startsAt: new Date(interview.startsAt),
    endsAt: interview.endsAt === null ? null : new Date(interview.endsAt),
  }));

  // The toolbar's calendar status (ADR-0169): dark renders nothing, and the
  // links open the settings modal's connections tab over THIS page.
  const { pathname } = useLocation();
  const [searchParams] = useSearchParams();
  const settingsConnectionsHref = settingsHref(pathname, searchParams, "connections");

  // The external events over the grid (ADR-0169): one read per visible week,
  // kept through a failed re-read and told in the status seat (D-295, D-445).
  const calendarOverlay = useCalendarBusyRead("/api/availability-busy", loaderData.calendar);

  return (
    <main className="mx-auto w-full max-w-shell p-6" data-testid="availability-panel">
      {/* Candidate pages keep the home/profile/conditions canvas across page types. */}
      <div className="mx-auto w-full max-w-shell">
        <PageHeader className="mb-4" title={t("title")} />
        {errorText !== null ? (
          <Banner variant="error" data-testid="availability-error">
            {errorText}
          </Banner>
        ) : null}
        {sendFailed !== null ? (
          <SendFailedBanner retry={sendFailed === "own" ? { send: retry, busy } : undefined} />
        ) : null}

        <section className="mb-3 rounded-card border border-border-soft bg-surface p-5 shadow-card">
          <p className="m-0 mb-3 text-fg-faint text-sub">{t("agentIntro")}</p>

          {hydrated ? (
            <AvailabilityCalendar
              slots={slots}
              interviews={interviews}
              timeZone={effectiveTimeZone}
              locale={i18n.language}
              leadTime={loaderData.leadTime}
              busy={busy}
              submitPayload={submitPayload}
              settingsConnectionsHref={settingsConnectionsHref}
              {...calendarOverlay}
            />
          ) : (
            // Pre-hydration placeholder: the frame's skeleton — toolbar, grid,
            // legend — so the surface never flashes an unrelated layout while
            // the calendar waits to measure its viewport on the client.
            <div data-testid="availability-skeleton">
              {/* Mirrors the calendar's own rhythm — toolbar row, day heads,
                the scroll viewport, legend row — so hydration swaps the two
                in place instead of jolting the page. */}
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
                <Skeleton className="h-5 w-28" />
                <Skeleton className="ml-auto h-control w-40" />
              </div>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}

export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}

// The settings modal opens over this route: a `?settings=`-only URL move
// (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";
