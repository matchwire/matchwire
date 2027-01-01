import { EmployerAskRefusedError, getDb, respondToAsk } from "@matchwire/db";
import {
  findRouteIntent,
  type ReportMarketAsideData,
  reportIntentSlot,
  reportMarketAsidePoint,
} from "@matchwire/edition";
import type {
  AskResponse,
  AskSourceRef,
  EmployerAskRule,
  EmployerAsks,
  EmployerFlowStage,
  EmployerReportEvent,
  EmployerReportEventKind,
  EmployerTrend,
  ReportWindow,
} from "@matchwire/schema";
import { ASK_RESPONSES, EMPLOYER_ASK_RULE_KEYS, REPORT_WINDOWS } from "@matchwire/schema";
import type { TFunction } from "i18next";
import type { CSSProperties, FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { data, Form, Link, redirect } from "react-router";
import { candidacyStateLabels } from "../components/candidacy-labels";
import { FragmentPoint, webFragmentData } from "../components/fragment-point";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { Chip } from "../components/ui/chip";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { EmptyState } from "../components/ui/empty-state";
import { PageHeader } from "../components/ui/page-header";
import type { EmployerReportJobOption, EmployerReportPageData } from "../employer-report.server";
import {
  employerAskHaveHref,
  findEmployerAskThreadHref,
  loadEmployerReportPage,
  resolveReportWindow,
} from "../employer-report.server";
import { loadWebFragment } from "../edition-web-fragment.server";
import { getInstance } from "../i18n/i18next.server";
import { formatDate } from "../lib/intl-format";
import { useInPageSave, usePressedHand } from "../lib/use-in-page-save";
import { useSendFailed } from "../lib/use-send-failed";
import { requireFullStaff } from "../org.server";
import type { Route } from "./+types/report";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { type TransportFailed, guardTransport } from "../lib/transport-failure";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * Employer report is one persistent surface with a job filter. Sections are
 * current market → activity → next move; `job` and `w` change the data but
 * never the page shape. The page's own write is `ask-respond`; an intent a
 * module adds is asked of its bundle before that branch, and community,
 * whose bundle is empty, answers it as any unknown intent. Responses are not
 * human decisions, so decision emphasis is inappropriate on this surface.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const url = new URL(request.url);
  const window = resolveReportWindow(url.searchParams.get("w"));
  const pageData = await loadEmployerReportPage(
    { organizationId: session.organizationId },
    session.personId,
    {
      window,
      jobParam: url.searchParams.get("job"),
    },
  );
  return {
    metaTitle: t("employerReport:metaTitle"),
    ...pageData,
    // What a module's fragment beside the market card renders from — nothing
    // in a build without one, and nothing asked on the day-one page, which
    // has no market section. The `load` gets the organization and the viewer
    // and nothing of the page's own reads.
    ...(pageData.dayOne === null
      ? await loadWebFragment(reportMarketAsidePoint, {
          organizationId: session.organizationId,
          personId: session.personId,
        })
      : {}),
  };
}

function isKindCoherenceReject(error: unknown) {
  return error !== null && typeof error === "object" && (error as Error).name === "ZodError";
}

/** The intents this action answers itself; a module's bundle cannot take one of these names. */
const CORE_INTENTS = ["ask-respond"];

/**
 * Request responses follow the shared authenticated intent-dispatch pattern.
 * Fact responses redirect only to catalog-derived destinations. Rework derives
 * its thread before saving because the response would suppress the source entry.
 * Refusals and mismatched rule/response pairs return 400. A module's own
 * intents are asked first, so the bundle is checked on every post: a
 * registration the branch below would shadow stops the first action. The
 * bundle's refusal is this action's 400, its completion is returned as it
 * is, and community, with nothing registered, answers a module's intent as
 * any unknown intent.
 */
export async function action({ request, context }: Route.ActionArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const orgContext = { organizationId: session.organizationId };
  const form = await request.formData();
  const invalid = () => data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  const intent = form.get("_action");
  const added = findRouteIntent(reportIntentSlot, intent, CORE_INTENTS);
  if (added !== undefined) {
    const result = await added.handle({
      request,
      formData: form,
      organizationId: session.organizationId,
      personId: session.personId,
      t,
    });
    if ("error" in result) return data(result, { status: 400 });
    return result;
  }
  if (intent !== "ask-respond") return invalid();

  const rule = form.get("rule");
  const response = form.get("response");
  const jobId = form.get("jobId");
  const refKeyValue = form.get("refKey");
  const refKey = typeof refKeyValue === "string" ? refKeyValue : "";
  if (
    typeof rule !== "string" ||
    !(EMPLOYER_ASK_RULE_KEYS as readonly string[]).includes(rule) ||
    typeof response !== "string" ||
    !(ASK_RESPONSES as readonly string[]).includes(response) ||
    typeof jobId !== "string"
  ) {
    return invalid();
  }
  const askRule = rule as EmployerAskRule;
  const askResponse = response as AskResponse;

  // Derive rework navigation before saving because the viewed response removes
  // its own source row. Thread identity comes from server evaluation, never form input.
  let threadHref: string | null = null;
  if (askResponse === "viewed") {
    if (askRule === "decline_pattern_tell") {
      // The draft's home is the tell page's ?draft=1 card — a
      // static per-job path, derived in the same before-the-save seat; the
      // redirect only executes after respondToAsk validated the job.
      threadHref = `/jobs/${jobId}/tell?draft=1`;
    } else {
      const url = new URL(request.url);
      threadHref = await findEmployerAskThreadHref(orgContext, session.personId, {
        window: resolveReportWindow(url.searchParams.get("w")),
        jobParam: url.searchParams.get("job"),
        jobId,
        rule: askRule,
        refKey,
      });
      if (threadHref === null) return invalid();
    }
  }

  try {
    await respondToAsk(
      getDb(),
      orgContext,
      { personId: session.personId },
      {
        jobId,
        rule: askRule,
        refKey,
        response: askResponse,
      },
    );
  } catch (error) {
    // job_not_found and the contract's kind-coherence reject both map to the
    // same generic 400 — a refusal MAPPING, not duplicate validation.
    if (error instanceof EmployerAskRefusedError || isKindCoherenceReject(error)) {
      return invalid();
    }
    throw error;
  }

  if (askResponse === "have") {
    const href = employerAskHaveHref(askRule, jobId);
    if (href !== null) return redirect(href);
  }
  if (threadHref !== null) return redirect(threadHref);
  return { ok: true as const, intent: "ask-respond" as const, response: askResponse };
}

const SECTION_HEADING_CLASSES = "mb-2.5 font-bold text-fg text-title";
const LINK_CLASSES = STANDALONE_LINK_CLASSES;

function windowLabels(t: TFunction<"employerReport">): Record<ReportWindow, string> {
  return { m1: t("window.m1"), m3: t("window.m3"), m6: t("window.m6") };
}

/** Granularity labels with extractable literal keys per `docs/i18n.md`. */
function granularityLabels(
  t: TFunction<"employerReport">,
): Record<"week" | "fortnight" | "month", string> {
  return {
    week: t("granularity.week"),
    fortnight: t("granularity.fortnight"),
    month: t("granularity.month"),
  };
}

/** Stage words shared by the funnel rows and the ask source line. */
function stageLabels(t: TFunction<"employerReport">): Record<EmployerFlowStage["stage"], string> {
  return {
    considered: t("stage.considered"),
    interested: t("stage.interested"),
    replied: t("stage.replied"),
    applied: t("stage.applied"),
    interviewing: t("stage.interviewing"),
    offered: t("stage.offered"),
  };
}

/** Changes only the window query while preserving independent job selection. */
function windowHref(window: ReportWindow, selectedParam: string | null): string {
  const params = new URLSearchParams();
  if (window !== "m1") params.set("w", window);
  if (selectedParam !== null) params.set("job", selectedParam);
  const query = params.toString();
  return query === "" ? "/report" : `/report?${query}`;
}

/** Toggles one job selection; the last selected job cannot be removed. */
function toggleHref(
  jobId: string,
  selected: readonly string[],
  allIds: readonly string[],
  window: ReportWindow,
): string | null {
  const isSelected = selected.includes(jobId);
  if (isSelected && selected.length === 1) return null;
  const next = isSelected
    ? selected.filter((id) => id !== jobId)
    : allIds.filter((id) => selected.includes(id) || id === jobId);
  const param = next.length === allIds.length ? null : next.join(",");
  return windowHref(window, param);
}

/** Sole display and control for the movement window. */
function WindowPicker({
  current,
  selectedParam,
  windowStart,
  generatedAt,
  timeZone,
}: {
  current: ReportWindow;
  selectedParam: string | null;
  windowStart: Date;
  generatedAt: Date;
  timeZone: string;
}) {
  const { t, i18n } = useTranslation("employerReport");
  const dateLabel = (instant: Date) =>
    formatDate(instant, timeZone, i18n.language, { month: "numeric", day: "numeric" });
  const labels = windowLabels(t);
  const range = t("window.range", {
    start: dateLabel(new Date(windowStart)),
    end: dateLabel(new Date(generatedAt)),
  });
  return (
    <div className="flex flex-wrap items-center gap-3">
      <nav
        aria-label={t("window.label")}
        className="inline-flex max-w-full flex-none overflow-hidden rounded-full border border-border"
        data-testid="report-window-picker"
      >
        {REPORT_WINDOWS.map((window) => (
          <Link
            key={window}
            to={windowHref(window, selectedParam)}
            aria-current={window === current ? "page" : undefined}
            data-testid={`report-window-${window}`}
            className={cn(
              "coarse-hit-target inline-flex items-center px-3.5 py-1 text-meta no-underline @max-xs:px-2.5",
              FOCUS_RING,
              window === current
                ? "bg-wire-tint font-semibold text-wire-text"
                : "text-fg-muted hover:bg-ink-tint",
            )}
          >
            {i18n.language === "en" ? (
              <span className="inline-grid items-center">
                <span
                  aria-hidden="true"
                  className="invisible col-start-1 row-start-1 font-semibold"
                >
                  {labels[window]}
                </span>
                <span className="col-start-1 row-start-1">{labels[window]}</span>
              </span>
            ) : (
              labels[window]
            )}
          </Link>
        ))}
      </nav>
      <span
        className="inline-block min-w-window-range-report text-right text-fg-faint text-sub tabular-nums"
        data-testid="report-window-range"
      >
        {i18n.language === "en" ? (
          <span className="inline-grid">
            {/* Reserve two tabular digits for every month and day. */}
            <span aria-hidden="true" className="invisible col-start-1 row-start-1">
              {range.replace(/\d+/g, "00")}
            </span>
            <span className="col-start-1 row-start-1">{range}</span>
          </span>
        ) : (
          range
        )}
      </span>
    </div>
  );
}

/** GET-link job filter that defaults to every published job. */
function JobFilter({
  options,
  selected,
  window,
}: {
  options: readonly EmployerReportJobOption[];
  selected: readonly string[];
  window: ReportWindow;
}) {
  const { t } = useTranslation("employerReport");
  const allIds = options.map((option) => option.jobId);
  const allSelected = selected.length === allIds.length;
  return (
    <nav
      aria-label={t("filter.label")}
      className="flex flex-wrap items-center gap-1.5"
      data-testid="report-job-filter"
    >
      <span className="text-fg-faint text-sub">{t("filter.prefix")}</span>
      {options.map((option) => {
        const isSelected = selected.includes(option.jobId);
        const href = toggleHref(option.jobId, selected, allIds, window);
        const classes = cn(
          "wrap-anywhere coarse-hit-target inline-flex items-center rounded-full border px-3.5 py-pill-y text-meta no-underline",
          FOCUS_RING,
          isSelected
            ? "border-wire bg-wire-tint font-semibold text-wire-text"
            : "border-border-soft text-fg-muted hover:bg-ink-tint",
        );
        return href === null ? (
          // A report requires at least one selected job.
          <span
            key={option.jobId}
            className={classes}
            data-testid={`report-job-chip-${option.jobId}`}
          >
            {option.title}
          </span>
        ) : (
          <Link
            key={option.jobId}
            to={href}
            aria-current={isSelected ? "true" : undefined}
            className={classes}
            data-testid={`report-job-chip-${option.jobId}`}
          >
            {option.title}
          </Link>
        );
      })}
      {options.length > 1 && !allSelected ? (
        <Link
          to={windowHref(window, null)}
          className={cn(
            "coarse-hit-target inline-flex items-center rounded-full border border-border-soft border-dashed px-3.5 py-pill-y text-fg-muted text-meta no-underline hover:bg-ink-tint",
            FOCUS_RING,
          )}
          data-testid="report-job-chip-all"
        >
          {t("filter.all")}
        </Link>
      ) : null}
    </nav>
  );
}

/** Market row limited to fit, seven-day arrivals, and salary bands. */
function MarketCells({
  fit,
  new7d,
  bands,
}: {
  fit: number;
  new7d: number;
  bands: { below: number; within: number; above: number } | null;
}) {
  const { t } = useTranslation("employerReport");
  return (
    <>
      <span className="min-w-0 wrap-break-word">
        <b className="mr-1 text-fg text-title tabular-nums">{fit}</b>
        <wbr />
        <span className="text-fg-faint text-sub">{t("market.fit")}</span>
      </span>
      <span className="min-w-0 wrap-break-word">
        <b className="mr-1 text-fg text-title tabular-nums">{`+${new7d}`}</b>
        <wbr />
        <span className="text-fg-faint text-sub">{t("market.new7d")}</span>
      </span>
      <span>
        {bands === null ? (
          <span className="text-fg-faint text-sub">{t("market.bandsAbsent")}</span>
        ) : (
          <span className="text-fg-muted text-sub tabular-nums">
            {t("market.bands", {
              below: bands.below,
              within: bands.within,
              above: bands.above,
            })}
          </span>
        )}
      </span>
    </>
  );
}

/**
 * What the market section hands the module's fragment beside its card: what
 * the loader got for the point, and the page's one submission path — whether
 * the rail carries a send, the function that puts a form on the rail and the
 * rail's latest answer.
 */
interface MarketAside {
  data: ReportMarketAsideData | undefined;
  busy: boolean;
  submit: (formData: FormData) => boolean;
  saved: Readonly<Record<string, unknown>> | undefined;
}

/**
 * Current market snapshot, intentionally independent of movement window. A
 * loaded module's fragment follows the card inside the section, on the same
 * rail: with nothing loaded for the point the section is the card alone.
 */
function MarketSection({
  data,
  titles,
  aside,
  timeZone,
}: {
  data: NonNullable<EmployerReportPageData["market"]>;
  titles: Record<string, string>;
  aside: MarketAside;
  timeZone: string;
}) {
  const { t } = useTranslation("employerReport");
  const multi = data.jobs.length > 1;
  return (
    <section className="space-y-3" data-testid="report-market">
      <h2 className={SECTION_HEADING_CLASSES}>{t("market.heading")}</h2>
      <div className="rounded-card border border-border-soft bg-surface p-5 shadow-card">
        <div className="flex flex-col">
          {data.union !== null ? (
            <div
              className="grid grid-cols-2 items-baseline gap-x-4 gap-y-2 border-border-soft border-b py-2.5 sm:grid-cols-(--report-market-cols)"
              style={
                {
                  "--report-market-cols": "minmax(120px,1fr) repeat(3, minmax(110px,1fr))",
                } as CSSProperties
              }
              data-testid="report-market-union"
            >
              <span className="font-semibold text-body text-fg">
                {t("market.unionLabel", { jobCount: data.jobs.length })}
              </span>
              <span className="min-w-0 wrap-break-word">
                <b
                  className="mr-1 text-fg text-section tabular-nums"
                  data-testid="report-market-union-fit"
                >
                  {data.union.fit}
                </b>
                <wbr />
                <span className="text-fg-faint text-sub">{t("market.fit")}</span>
              </span>
              <span className="min-w-0 wrap-break-word">
                <b className="mr-1 text-fg text-section tabular-nums">{`+${data.union.new7d}`}</b>
                <wbr />
                <span className="text-fg-faint text-sub">{t("market.new7d")}</span>
              </span>
              <span />
            </div>
          ) : null}
          {data.jobs.map((job, index) => (
            <div
              key={job.jobId}
              className={cn(
                "grid grid-cols-2 items-baseline gap-x-4 gap-y-2 py-2.5 sm:grid-cols-(--report-market-cols)",
                index > 0 && "border-border-soft border-t",
              )}
              style={
                {
                  "--report-market-cols": "minmax(120px,1fr) repeat(3, minmax(110px,1fr))",
                } as CSSProperties
              }
              data-testid={`report-market-row-${job.jobId}`}
            >
              <span className="font-semibold text-body text-fg">
                {titles[job.jobId] ?? t("market.unknownJob")}
              </span>
              <MarketCells fit={job.fit} new7d={job.new7d} bands={job.bands} />
            </div>
          ))}
        </div>
        <p className="m-0 mt-3 text-fg-faint text-sub" data-testid="report-market-note">
          {multi ? t("market.noteUnion") : t("market.noteSingle")}
        </p>
      </div>
      <FragmentPoint
        point={reportMarketAsidePoint}
        data={aside.data}
        busy={aside.busy}
        submit={aside.submit}
        saved={aside.saved}
        timeZone={timeZone}
      />
    </section>
  );
}

/** The bar beside a printed count: its length is the count's share of the largest one in the list. */
function CountBar({ count, max }: { count: number; max: number }) {
  return (
    <span aria-hidden="true" className="h-2 overflow-hidden rounded-full bg-ink-tint">
      <span
        className="block h-full w-(--report-bar-width) rounded-full bg-wire opacity-70"
        style={{ "--report-bar-width": `${Math.round((count / max) * 100)}%` } as CSSProperties}
      />
    </span>
  );
}

/**
 * One line per bucket of the trend: the day it starts, its count and the bar.
 * The last bucket is still running, so its line says that it ends today. The
 * three columns need 219px, and the card of a 320px screen has less, so the
 * day's column gives way there and its text folds.
 */
function TrendRows({
  points,
  dateLabel,
}: {
  points: EmployerTrend["points"];
  dateLabel: (instant: Date) => string;
}) {
  const { t } = useTranslation("employerReport");
  const max = Math.max(1, ...points.map((point) => point.count));
  return (
    <ul className="m-0 flex list-none flex-col gap-1.5 p-0" data-testid="report-trend-rows">
      {points.map((point, index) => {
        const start = dateLabel(new Date(point.start));
        return (
          <li
            key={start}
            className="grid grid-cols-(--report-trend-cols) items-center gap-2"
            style={
              { "--report-trend-cols": "minmax(0, 9em) 3em minmax(1.5em, 1fr)" } as CSSProperties
            }
          >
            <span
              className="min-w-0 wrap-break-word text-fg-muted text-meta tabular-nums"
              data-testid="report-trend-start"
            >
              {index === points.length - 1 ? t("move.trendUntilToday", { start }) : start}
            </span>
            <b className="text-body text-fg tabular-nums">{point.count}</b>
            <CountBar count={point.count} max={max} />
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Shared funnel row with stage, count, previous-stage rate, and bar. Omit
 * unmeasurable stages rather than showing false zero. Direct inflow can exceed
 * the prior stage, so its undefined rate renders as a dash.
 */
function FunnelRows({
  stages,
  ariaLabel,
  testId,
}: {
  stages: readonly EmployerFlowStage[];
  ariaLabel: string;
  testId?: string;
}) {
  const { t } = useTranslation("employerReport");
  const visible = stages.filter(
    (stage): stage is EmployerFlowStage & { count: number } =>
      stage.measurable && stage.count !== null,
  );
  const max = Math.max(1, ...visible.map((stage) => stage.count));
  const labels = stageLabels(t);
  return (
    <div role="img" aria-label={ariaLabel} className="flex flex-col gap-1.5" data-testid={testId}>
      {visible.map((stage) => (
        // The name keeps its 7.5em and never narrows. A card too narrow for
        // the name beside the count, the rate and a bar of at least 1.5em
        // sends those three to the next line as one group, so the counts stay
        // in one column under the names. The outer box carries the 7.5em: on
        // the name itself the em would resolve against the name's smaller
        // type. 1.5em, not 2em: the VRT world's 390 card (a 15px scrollbar)
        // is 283.5px wide, and the row needs 279px to stay on one line.
        <div
          key={stage.stage}
          className="flex flex-wrap items-center gap-x-2"
          style={
            {
              "--report-funnel-stage": "7.5em",
              "--report-funnel-rest": "calc(9.5em + 1rem)",
              "--report-funnel-cols": "3em 5em minmax(1.5em, 1fr)",
            } as CSSProperties
          }
        >
          <span className="flex w-(--report-funnel-stage) max-w-full flex-none">
            <span className="min-w-0 wrap-break-word text-fg-muted text-meta">
              {labels[stage.stage]}
            </span>
          </span>
          <span className="grid min-w-0 flex-1 basis-(--report-funnel-rest) grid-cols-(--report-funnel-cols) items-center gap-2">
            <b
              className="text-body text-fg tabular-nums"
              data-testid={`${testId}-count-${stage.stage}`}
            >
              {stage.count}
            </b>
            <span className="text-fg-faint text-sub tabular-nums">
              {stage.rateFromPrevious === null
                ? t("move.rateDash")
                : t("move.fromPrevious", { pct: stage.rateFromPrevious })}
            </span>
            <CountBar count={stage.count} max={max} />
          </span>
        </div>
      ))}
    </div>
  );
}

/** Erased subjects use a form that makes no name claim. */
function eventText(
  event: EmployerReportEvent,
  t: TFunction<"employerReport">,
  pipelineT: TFunction,
): string {
  // erased ⇒ null: the row renders the honest nameless sentence.
  const candidate =
    event.candidateName === null
      ? t("events.erasedPerson")
      : t("events.person", { name: event.candidateName });
  switch (event.kind) {
    case "published":
      return t("events.published");
    case "interested":
      return t("events.interested", { candidate });
    case "replied":
      return t("events.replied", { candidate });
    case "applied":
      return t("events.applied", { candidate });
    case "interview_confirmed":
      return t("events.interviewConfirmed", { candidate });
    case "transition": {
      const state = event.toState === null ? "" : candidacyStateLabels(pipelineT)[event.toState];
      return event.deciderName === null
        ? t("events.transition", { candidate, state })
        : t("events.transitionBy", {
            candidate,
            state,
            decider: t("events.person", { name: event.deciderName }),
          });
    }
  }
}

/** Movement section and the sole placement of its window selector. */
function MoveSection({
  data,
  titles,
  selectedParam,
  timeZone,
}: {
  data: EmployerReportPageData & {
    flow: NonNullable<EmployerReportPageData["flow"]>;
    trend: NonNullable<EmployerReportPageData["trend"]>;
    events: NonNullable<EmployerReportPageData["events"]>;
  };
  titles: Record<string, string>;
  selectedParam: string | null;
  timeZone: string;
}) {
  const { t, i18n } = useTranslation("employerReport");
  const { t: pipelineT } = useTranslation("pipeline");
  const { flow, trend, events, highlight } = data;
  const dateLabel = (instant: Date) =>
    formatDate(instant, timeZone, i18n.language, { month: "numeric", day: "numeric" });
  const multi = flow.jobs.length > 1;
  // A recorded match makes the trend measurable, so the page then has a number to show.
  const quiet = flow.total.cohortSize === 0 && events.totalCount === 0 && !trend.measurable;
  // Combine first stage arrivals and terminal bad news into one factual timeline.
  // Names resolve at read time; erased subjects are stated without an invented name.
  const highlightCandidate =
    highlight === null
      ? ""
      : highlight.candidateName === null
        ? t("events.erasedPerson")
        : t("events.person", { name: highlight.candidateName });
  const highlightRows =
    highlight === null
      ? []
      : [
          ...highlight.entries.map((entry) => ({
            key: `stage-${entry.stage}`,
            occurredAt: new Date(entry.occurredAt),
            label: t("highlight.entry", {
              candidate: highlightCandidate,
              stage: stageLabels(t)[entry.stage],
            }),
            bad: false,
          })),
          ...(highlight.outcome === null
            ? []
            : [
                {
                  key: `outcome-${highlight.outcome.toState}`,
                  occurredAt: new Date(highlight.outcome.occurredAt),
                  label: t("highlight.entry", {
                    candidate: highlightCandidate,
                    stage: candidacyStateLabels(pipelineT)[highlight.outcome.toState],
                  }),
                  bad: true,
                },
              ]),
        ].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
  return (
    <section className="space-y-4" data-testid="report-move">
      <div className="@container mb-2.5 flex flex-wrap items-baseline gap-2.5">
        <h2 className="m-0 font-bold text-fg text-title">{t("move.heading")}</h2>
        <div className="ml-auto font-normal">
          <WindowPicker
            current={data.window}
            selectedParam={selectedParam}
            windowStart={flow.windowStart}
            generatedAt={flow.generatedAt}
            timeZone={timeZone}
          />
        </div>
      </div>
      {quiet ? (
        // Published jobs with no activity get an honest empty state, not a zero dashboard.
        <EmptyState
          title={t("empty.quiet")}
          // empty-action-none: Report a quiet period until the market or system generates activity.
          action={null}
          data-testid="report-quiet"
        />
      ) : (
        <>
          <div className="grid items-stretch gap-3 min-[901px]:grid-cols-2">
            <div className="rounded-card border border-border-soft bg-surface p-5 shadow-card">
              <p className="m-0 mb-3 text-fg-muted text-sub" data-testid="report-funnel-kicker">
                {t("move.funnelKicker", { pairCount: flow.total.cohortSize })}
              </p>
              <FunnelRows
                stages={flow.total.stages}
                ariaLabel={t("move.totalFunnelAria")}
                testId="report-funnel-total"
              />
              {trend.measurable ? (
                <p className="m-0 mt-3 text-fg-faint text-sub" data-testid="report-considered-note">
                  {t("move.consideredNote")}
                </p>
              ) : null}
              <p className="m-0 mt-3 text-fg-faint text-sub">{t("move.directApplyNote")}</p>
            </div>
            <div
              className="rounded-card border border-border-soft bg-surface p-5 shadow-card"
              data-testid="report-trend"
            >
              <h3 className="m-0 mb-2 font-bold text-body text-fg">
                {t("move.trendHeading", {
                  granularity: granularityLabels(t)[trend.granularity],
                })}
              </h3>
              {trend.measurable ? (
                <>
                  <TrendRows points={trend.points} dateLabel={dateLabel} />
                  <p className="m-0 mt-3 text-fg-faint text-sub">{t("move.trendNote")}</p>
                </>
              ) : (
                // Before the first match nothing is known, so no row claims a zero.
                <p className="m-0 text-body text-fg-muted" data-testid="report-trend-quiet">
                  {t("move.trendQuiet")}
                </p>
              )}
            </div>
          </div>
          {multi ? (
            <div
              className="rounded-card border border-border-soft bg-surface p-5 shadow-card"
              data-testid="report-byjob"
            >
              <h3 className="m-0 font-semibold text-body text-fg">{t("move.byJobKicker")}</h3>
              <p className="m-0 mb-3 text-fg-muted text-sub">{t("move.byJobHint")}</p>
              <div className="grid grid-cols-funnel gap-x-7 gap-y-4">
                {flow.jobs.map((job) => (
                  <div key={job.jobId} data-testid={`report-byjob-${job.jobId}`}>
                    <h4 className="m-0 mb-2 font-semibold text-fg text-body">
                      {titles[job.jobId] ?? t("market.unknownJob")}
                    </h4>
                    <FunnelRows
                      stages={job.stages}
                      ariaLabel={t("move.jobFunnelAria", {
                        jobTitle: titles[job.jobId] ?? "",
                      })}
                      testId={`report-funnel-${job.jobId}`}
                    />
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          <div
            className={
              highlight === null ? undefined : "grid items-start gap-4 min-[901px]:grid-cols-events"
            }
          >
            <div className="@container rounded-card border border-border-soft bg-surface p-5 shadow-card">
              <p className="m-0 mb-3 text-fg-muted text-sub">{t("events.heading")}</p>
              {events.items.length === 0 ? (
                <p className="m-0 text-body text-fg-muted" data-testid="report-events-empty">
                  {t("events.empty")}
                </p>
              ) : (
                <ul
                  className="@2xl:block @2xl:columns-2 @2xl:gap-x-7 m-0 flex list-none flex-col gap-2 p-0"
                  data-testid="report-events"
                >
                  {events.items.map((event, index) => (
                    <li
                      // biome-ignore lint/suspicious/noArrayIndexKey: one kind repeats across a feed, so the position disambiguates; the feed is read-only.
                      key={`${event.kind}-${index}`}
                      className="@2xl:mb-2 flex flex-wrap items-baseline gap-x-2 break-inside-avoid text-body"
                    >
                      <span className="text-fg-faint text-meta tabular-nums">
                        {dateLabel(new Date(event.occurredAt))}
                      </span>
                      {/* A real job title runs past a 320 canvas as one nowrap pill
                          (D-223 (d)): the chip wraps inside the row instead. */}
                      <Chip
                        tier="quiet"
                        wrap
                        className="wrap-anywhere"
                        data-testid="report-event-job"
                      >
                        {titles[event.jobId] ?? t("market.unknownJob")}
                      </Chip>
                      <span
                        className={cn("wrap-anywhere", event.bad ? "text-error-text" : "text-fg")}
                        data-testid="report-event-text"
                      >
                        {eventText(event, t, pipelineT)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {events.totalCount > events.items.length ? (
                <p className="m-0 mt-3 text-fg-faint text-sub" data-testid="report-events-more">
                  {t("events.more", { moreCount: events.totalCount - events.items.length })}
                </p>
              ) : null}
            </div>
            {highlight !== null ? (
              // Show only facts derived from report data; never synthesize a narrative.
              <aside className="rounded-card bg-surface-2 p-4" data-testid="report-highlight">
                <p
                  className="wrap-anywhere m-0 mb-2 font-semibold text-fg-muted text-sub"
                  data-testid="report-highlight-heading"
                >
                  {t("highlight.heading", {
                    jobTitle: titles[highlight.jobId] ?? t("market.unknownJob"),
                  })}
                </p>
                <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                  {highlightRows.map((row) => (
                    <li key={row.key} className="flex items-baseline gap-2 text-body">
                      <span className="text-fg-faint text-meta tabular-nums">
                        {dateLabel(row.occurredAt)}
                      </span>
                      <span
                        className={cn("wrap-anywhere", row.bad ? "text-error-text" : "text-fg")}
                        data-testid="report-highlight-row"
                      >
                        {row.label}
                      </span>
                    </li>
                  ))}
                </ul>
              </aside>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}

/**
 * The rule id is the copy key; titles are not stored with ask records. The
 * body takes the entry's source because the records-sourced rule states its
 * aggregate (count, criterion and response) in the sentence itself — every
 * other rule's body ignores it.
 */
function askRuleCopy(
  t: TFunction<"employerReport">,
): Record<EmployerAskRule, { title: string; body: (source: AskSourceRef) => string }> {
  return {
    tell_unwritten: {
      title: t("next.tellUnwritten.title"),
      body: () => t("next.tellUnwritten.body"),
    },
    interview_criteria_gap: {
      title: t("next.interviewCriteriaGap.title"),
      body: () => t("next.interviewCriteriaGap.body"),
    },
    reply_rate_talking_points: {
      title: t("next.replyRateTalkingPoints.title"),
      body: () => t("next.replyRateTalkingPoints.body"),
    },
    interview_rate_slots: {
      title: t("next.interviewRateSlots.title"),
      body: () => t("next.interviewRateSlots.body"),
    },
    agent_draft: {
      title: t("next.agentDraft.title"),
      body: () => t("next.agentDraft.body"),
    },
    decline_pattern_tell: {
      title: t("next.declinePatternTell.title"),
      body: (source) =>
        // The engine builds this rule only from a records source; the empty
        // arm narrows the type and renders nothing rather than wrong copy.
        source.type === "records"
          ? t("next.declinePatternTell.body", {
              n: source.count,
              aspect: source.aspect,
              answer: source.answer,
            })
          : "",
    },
  };
}

/**
 * Compact event noun used in request-card source lines rather than event prose.
 */
function askEventLabels(t: TFunction<"employerReport">): Record<EmployerReportEventKind, string> {
  return {
    published: t("next.event.published"),
    interested: t("next.event.interested"),
    replied: t("next.event.replied"),
    applied: t("next.event.applied"),
    interview_confirmed: t("next.event.interview_confirmed"),
    transition: t("next.event.transition"),
  };
}

/** Formats a source as event date and noun, a decline-record span, or a stage-to-stage rate. */
function askSourceLine(
  source: AskSourceRef,
  t: TFunction<"employerReport">,
  language: string,
  timeZone: string,
): string {
  const day = (instant: Date) =>
    formatDate(instant, timeZone, language, { month: "numeric", day: "numeric" });
  if (source.type === "event") {
    return t("next.sourceEvent", {
      date: day(new Date(source.occurredAt)),
      event: askEventLabels(t)[source.kind],
    });
  }
  if (source.type === "records") {
    // Explain the aggregate in both the text and the source line.
    return t("next.sourceRecords", {
      n: source.count,
      from: day(new Date(source.from)),
      to: day(new Date(source.to)),
    });
  }
  const labels = stageLabels(t);
  return t("next.sourceFlow", {
    pct: source.ratePct,
    from: labels[source.from],
    to: labels[source.to],
  });
}

/** One ask card's identity on the page — its React key and its responses' hand prefix. */
function askCard(entry: EmployerAsks["items"][number]): string {
  return `${entry.jobId}-${entry.rule}-${entry.refKey}`;
}

/**
 * Next-action cards contain job, rule-specific copy, one source line, and
 * responses. Keep the section heading when empty so structure remains stable.
 * These bookkeeping responses are neutral, not human-decision actions.
 */
function NextMoveSection({
  asks,
  titles,
  window,
  selectedParam,
  timeZone,
  busy,
  pressed,
  onAskSubmit,
}: {
  asks: EmployerAsks;
  titles: Record<string, string>;
  window: ReportWindow;
  selectedParam: string | null;
  timeZone: string;
  /** Whether the page's rail carries a send: the responses that ride it are disabled meanwhile. */
  busy: boolean;
  /** The key of the response whose send the rail carries — that button alone spins. */
  pressed: string | null;
  /** The form's submit, told which card it came from. */
  onAskSubmit: (event: FormEvent<HTMLFormElement>, card: string) => void;
}) {
  const { t, i18n } = useTranslation("employerReport");
  const copy = askRuleCopy(t);
  // Preserve job and window URL state so the action can rederive rework navigation.
  const postHref = windowHref(window, selectedParam);
  return (
    <section className="space-y-3" data-testid="report-next">
      <h2 className={SECTION_HEADING_CLASSES}>{t("next.heading")}</h2>
      {asks.items.length === 0 ? (
        <EmptyState
          title={t("next.empty")}
          // empty-action-none: There are no requests left to handle.
          action={null}
          data-testid="report-next-empty"
        />
      ) : (
        <div className="grid grid-cols-ask gap-3">
          {asks.items.map((entry) => (
            <div
              key={askCard(entry)}
              className="rounded-row border border-border-soft bg-surface px-card-tight py-4 shadow-card"
              data-testid={`report-ask-${entry.rule}`}
            >
              <h3 className="m-0 mb-1.5 flex flex-wrap items-baseline gap-2 font-bold text-body text-fg">
                <Chip tier="quiet" wrap className="wrap-anywhere" data-testid="report-ask-job">
                  {titles[entry.jobId] ?? t("market.unknownJob")}
                </Chip>
                {copy[entry.rule].title}
              </h3>
              <p className="m-0 mb-2.5 text-fg-muted text-meta">
                {copy[entry.rule].body(entry.source)}
              </p>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <Form
                  method="post"
                  action={postHref}
                  className="flex flex-wrap items-center gap-2"
                  onSubmit={(event) => onAskSubmit(event, askCard(entry))}
                >
                  <input type="hidden" name="_action" value="ask-respond" />
                  <input type="hidden" name="rule" value={entry.rule} />
                  <input type="hidden" name="jobId" value={entry.jobId} />
                  <input type="hidden" name="refKey" value={entry.refKey} />
                  {entry.kind === "fact" ? (
                    <>
                      <Button
                        type="submit"
                        name="response"
                        value="have"
                        variant="outline"
                        size="sm"
                        data-testid={`report-ask-have-${entry.rule}`}
                      >
                        {t("next.have")}
                      </Button>
                      <Button
                        type="submit"
                        name="response"
                        value="none"
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        busy={pressed === `${askCard(entry)}:none`}
                        data-testid={`report-ask-none-${entry.rule}`}
                      >
                        {t("next.none")}
                      </Button>
                      <Button
                        type="submit"
                        name="response"
                        value="later"
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        busy={pressed === `${askCard(entry)}:later`}
                        data-testid={`report-ask-later-${entry.rule}`}
                      >
                        {t("next.later")}
                      </Button>
                    </>
                  ) : (
                    <Button
                      type="submit"
                      name="response"
                      value="viewed"
                      variant="outline"
                      size="sm"
                      data-testid="report-ask-view-draft"
                    >
                      {t("next.viewDraft")}
                    </Button>
                  )}
                </Form>
                {/* employerAskInputRefSchema guarantees a direct path from each
                    fact request to the corresponding input surface. */}
                {entry.input.kind !== "thread" ? (
                  <Link
                    to={
                      entry.input.kind === "tell"
                        ? `/jobs/${entry.input.jobId}/tell`
                        : `/jobs/${entry.input.jobId}`
                    }
                    className={cn(LINK_CLASSES, "text-sub")}
                    data-testid={`report-ask-write-${entry.rule}`}
                  >
                    {t("next.write")}
                  </Link>
                ) : null}
                <span className="text-fg-faint text-sub" data-testid="report-ask-source">
                  {askSourceLine(entry.source, t, i18n.language, timeZone)}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * The action's response shapes — the page's one fetcher rail is typed on it.
 * The last member is a module's intent completing: its name is the module's,
 * and the fields it carries beyond `ok` and `intent` are the module's
 * fragment's to read.
 */
type SaveData =
  | { error: string }
  | { ok: true; intent: "ask-respond"; response: AskResponse }
  | { ok: true; intent: string };

export default function ReportPage({ loaderData, actionData }: Route.ComponentProps) {
  const { t } = useTranslation("employerReport");
  const titles = Object.fromEntries(
    loaderData.options.map((option) => [option.jobId, option.title]),
  );
  const allSelected = loaderData.selectedJobIds.length === loaderData.options.length;
  const selectedParam = allSelected ? null : loaderData.selectedJobIds.join(",");
  // With JS the page's in-page writes submit on one fetcher rail (§1-6):
  // ask-respond's none/later confirms with a verb-specific completion toast,
  // and the router's default revalidation removes the answered card.
  // have/viewed stay document navigations (their redirect legs) — the
  // submitter branch below leaves them alone. A module's intent completing
  // is no toast of this page's: the module's fragment, handed the same rail
  // (`busy`, `submitPayload`, and the rail's latest answer), toasts its own.
  const {
    data: saveData,
    submitSave,
    busy,
    submitPayload,
    retry,
  } = useInPageSave<SaveData | TransportFailed>((saved) => {
    if (!("response" in saved)) return null;
    if (saved.response === "none" || saved.response === "later") {
      return {
        title: saved.response === "none" ? t("next.noneNote") : t("next.laterNote"),
        dedupeKey: "report-ask-saved",
      };
    }
    return null;
  });
  // Only the responses that stay on this page ride the rail; have/viewed
  // proceed as native navigations into their redirects — the rail never
  // drops them, so they stay pressable while it carries a send (D-363).
  // The rail's responses are disabled meanwhile and the pressed one spins.
  const { pressed, press } = usePressedHand(busy);
  const submitAskSave = (event: FormEvent<HTMLFormElement>, card: string): void => {
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const response = submitter instanceof HTMLButtonElement ? submitter.value : null;
    if (response !== "none" && response !== "later") return;
    if (submitSave(event)) press(`${card}:${response}`);
  };
  // The fetcher response outranks actionData in BOTH directions: a later
  // rail save must clear a banner left by an earlier no-JS post. Rendering
  // actionData at all is the 400-visibility fix — both legs report here.
  const source = saveData ?? actionData;
  const error = source !== undefined && "error" in source ? source.error : null;
  // A send cut off before the verdict keeps the card it came from (D-248).
  const sendFailed = useSendFailed(source);
  const errorBanner =
    error !== null ? (
      <Banner variant="error" data-testid="report-error">
        {error}
      </Banner>
    ) : sendFailed !== null ? (
      <SendFailedBanner retry={sendFailed === "own" ? { send: retry, busy } : undefined} />
    ) : null;

  // Without published jobs, render only the honest empty state and day-one action.
  if (loaderData.dayOne !== null) {
    return (
      <main className="mx-auto w-full max-w-shell p-6">
        <div className="mx-auto w-full max-w-shell space-y-8">
          <PageHeader title={t("title")} />
          {errorBanner}
          <EmptyState
            title={t("empty.noPublished")}
            action={
              <Link
                to={loaderData.dayOne.href}
                className={LINK_CLASSES}
                data-testid="report-day1-link"
              >
                {loaderData.dayOne.href === "/company"
                  ? t("empty.day1Company")
                  : t("empty.day1FirstJob")}
              </Link>
            }
            data-testid="report-day1"
          />
        </div>
      </main>
    );
  }

  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell space-y-6">
        <PageHeader title={t("title")} />
        {errorBanner}
        <JobFilter
          options={loaderData.options}
          selected={loaderData.selectedJobIds}
          window={loaderData.window}
        />
        {loaderData.market !== null ? (
          <MarketSection
            data={loaderData.market}
            titles={titles}
            aside={{
              data: webFragmentData(reportMarketAsidePoint, loaderData),
              busy,
              submit: submitPayload,
              saved: source,
            }}
            timeZone={loaderData.timeZone}
          />
        ) : null}
        {loaderData.flow !== null && loaderData.trend !== null && loaderData.events !== null ? (
          <MoveSection
            data={{
              ...loaderData,
              flow: loaderData.flow,
              trend: loaderData.trend,
              events: loaderData.events,
            }}
            titles={titles}
            selectedParam={selectedParam}
            timeZone={loaderData.timeZone}
          />
        ) : null}
        {loaderData.asks !== null ? (
          <NextMoveSection
            asks={loaderData.asks}
            titles={titles}
            window={loaderData.window}
            selectedParam={selectedParam}
            timeZone={loaderData.timeZone}
            busy={busy}
            pressed={pressed}
            onAskSubmit={submitAskSave}
          />
        ) : null}
      </div>
    </main>
  );
}

// The staff settings modal opens over this route: a `?settings=`-only URL
// move (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
