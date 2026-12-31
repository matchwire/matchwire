import { type ReportsMarketAsideData, reportsMarketAsidePoint } from "@matchwire/edition";
import type {
  CandidateReport,
  ReportEvent,
  ReportFunnelStage,
  ReportWindow,
} from "@matchwire/schema";
import { REPORT_WINDOWS } from "@matchwire/schema";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { candidacyStateLabels } from "../components/candidacy-labels";
import { FragmentPoint, webFragmentData } from "../components/fragment-point";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { EmptyState } from "../components/ui/empty-state";
import { PageHeader } from "../components/ui/page-header";
import { SECTION_HEADING_CLASSES } from "../components/ui/section-heading";
import { StatCard } from "../components/ui/stat-card";
import { loadWebFragment } from "../edition-web-fragment.server";
import { getInstance } from "../i18n/i18next.server";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { formatCurrency, formatDate } from "../lib/intl-format";
import type { ReportMarket } from "../report.server";
import { loadReportPage, resolveReportWindow } from "../report.server";
import { requireCandidateSession } from "../session.server";
import type { Route } from "./+types/reports";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * Candidate report ordered current market, then windowed movement. The page
 * is read-only — it exports no action. Funnel stages remain neutral: interview
 * scheduling is progress, not a recorded hiring decision.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(context);
  const window = resolveReportWindow(new URL(request.url).searchParams.get("window"));
  const pageData = await loadReportPage(session.personId, window);
  return {
    metaTitle: t("reports:metaTitle"),
    ...pageData,
    // What a module's fragment beside the market tiles renders from — nothing
    // in a build without one. The `load` gets the person's own lower bounds
    // per currency, the value the market tiles already read, and nothing of
    // the page's other reads; it is asked on every report, a paused one too.
    ...(await loadWebFragment(reportsMarketAsidePoint, {
      salaryMinByCurrency: pageData.market?.salaryMinByCurrency ?? {},
    })),
  };
}

/**
 * Typed literal-key labels keep extraction complete and make vocabulary growth
 * a compile error.
 */
function stageLabels(t: TFunction<"reports">): Record<ReportFunnelStage, string> {
  return {
    considered: t("stage.considered"),
    frame_matched: t("stage.frame_matched"),
    mutual: t("stage.mutual"),
    applied: t("stage.applied"),
    interview_confirmed: t("stage.interview_confirmed"),
  };
}

function windowLabels(t: TFunction<"reports">): Record<ReportWindow, string> {
  return { m1: t("window.m1"), m3: t("window.m3"), m6: t("window.m6") };
}

/** The window picker — THE one place the period is named. */
function WindowPicker({ current }: { current: ReportWindow }) {
  const { t, i18n } = useTranslation("reports");
  const labels = windowLabels(t);
  return (
    <nav
      aria-label={t("window.label")}
      className="inline-flex max-w-full flex-none overflow-hidden rounded-full border border-border"
      data-testid="reports-window-picker"
    >
      {REPORT_WINDOWS.map((window) => (
        <Link
          key={window}
          to={window === "m1" ? "/reports" : `/reports?window=${window}`}
          aria-current={window === current ? "page" : undefined}
          data-testid={`reports-window-${window}`}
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
              <span aria-hidden="true" className="invisible col-start-1 row-start-1 font-semibold">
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
  );
}

/**
 * Current market values in equal-width neutral StatCards that stand on the
 * page's ground, with no card around them. A loaded module's fragment follows
 * the tiles and their footnote inside the section: with nothing loaded for the
 * point the section is those alone.
 */
function MarketSection({
  market,
  aside,
  timeZone,
}: {
  market: ReportMarket | null;
  aside: ReportsMarketAsideData | undefined;
  timeZone: string;
}) {
  const { t, i18n } = useTranslation("reports");
  const moneyFor = (currency: string): string | undefined => {
    const min = market?.salaryMinByCurrency[currency];
    return min === undefined
      ? undefined
      : formatCurrency(min, currency, i18n.language, { maximumFractionDigits: 0 });
  };
  // Show currency detail only when multiple currencies make it more informative
  // than the total.
  const currencyBreakdown =
    market !== null && market.count.byCurrency.length > 1
      ? market.count.byCurrency
          .map((row) => {
            if (row.applied === "no_row") {
              return t("market.currencyNoRow", { currency: row.currency, jobCount: row.count });
            }
            // A lowered currency also counts jobs below the saved amount, so
            // the line must not name that amount (ADR-0241).
            const money = market.loweredCurrencies.includes(row.currency)
              ? undefined
              : moneyFor(row.currency);
            return money === undefined
              ? t("market.currencyPlain", { currency: row.currency, jobCount: row.count })
              : t("market.currencyMatched", { currency: row.currency, jobCount: row.count, money });
          })
          .join(t("market.currencyJoin"))
      : "";
  // Render one salary-band tile per matched currency, using the candidate's
  // requested band and the strict bandSatisfied count.
  const bandTiles =
    market === null ? [] : market.count.byCurrency.filter((row) => row.applied === "matched");
  return (
    <section className="mb-5" data-testid="reports-market">
      <h2 className={`${SECTION_HEADING_CLASSES} mb-2.5`}>{t("market.heading")}</h2>
      {market !== null ? (
        <div>
          <div className="grid grid-cols-stat gap-2.5">
            <StatCard
              label={t("market.matchingJobs")}
              value={<span data-testid="reports-market-total">{market.count.total}</span>}
              sub={currencyBreakdown === "" ? undefined : currencyBreakdown}
            />
            {bandTiles.map((row) => {
              const money = moneyFor(row.currency);
              return (
                <StatCard
                  key={row.currency}
                  label={t("market.bandTile", { currency: row.currency })}
                  value={
                    <span data-testid={`reports-market-band-${row.currency}`}>
                      {row.bandSatisfied}
                    </span>
                  }
                  sub={money === undefined ? undefined : t("market.bandTileSub", { money })}
                />
              );
            })}
            <StatCard
              label={t("market.newLast7Days")}
              value={
                <span data-testid="reports-market-new7">{`+${market.count.newLast7Days}`}</span>
              }
            />
          </div>
          <p className="m-0 mt-2.5 text-fg-faint text-sub">{t("market.footnote")}</p>
        </div>
      ) : null}
      <FragmentPoint point={reportsMarketAsidePoint} data={aside} timeZone={timeZone} />
    </section>
  );
}

/** One dated event row's verb. */
function eventLabel(event: ReportEvent, t: TFunction<"reports">, pipelineT: TFunction): string {
  switch (event.kind) {
    case "candidacy_transition":
      return event.toState === "applied" || event.toState === null
        ? t("events.applied")
        : t("events.transition", { state: candidacyStateLabels(pipelineT)[event.toState] });
    case "mutual":
      return t("events.mutual");
    case "interview_confirmed":
      return t("events.interviewConfirmed");
  }
}

function EventsSection({
  report,
  jobTitles,
  timeZone,
}: {
  report: CandidateReport;
  jobTitles: Record<string, string>;
  timeZone: string;
}) {
  const { t, i18n } = useTranslation("reports");
  const { t: pipelineT } = useTranslation("pipeline");
  const dateLabel = (instant: Date) =>
    formatDate(instant, timeZone, i18n.language, { month: "numeric", day: "numeric" });
  const moreCount = report.events.totalCount - report.events.items.length;
  const highlight = report.highlight;
  // Combine first stage arrivals and terminal bad news for the highlighted
  // candidacy into one chronological factual timeline.
  const highlightRows =
    highlight === null
      ? []
      : [
          ...highlight.entries.map((entry) => ({
            key: `stage-${entry.stage}`,
            occurredAt: new Date(entry.occurredAt),
            label: stageLabels(t)[entry.stage],
          })),
          ...report.events.items
            .filter(
              (event) =>
                event.kind === "candidacy_transition" &&
                highlight.candidacyId !== null &&
                event.candidacyId === highlight.candidacyId &&
                (event.toState === "declined" || event.toState === "withdrawn"),
            )
            .map((event) => ({
              key: `transition-${event.toState}`,
              occurredAt: new Date(event.occurredAt),
              label: eventLabel(event, t, pipelineT),
            })),
        ].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
  return (
    <div
      className={
        highlight === null ? undefined : "grid items-start gap-3 min-[901px]:grid-cols-events"
      }
    >
      <div className="@container rounded-card border border-border-soft bg-surface p-5 shadow-card">
        <p className="m-0 mb-1.5 text-fg-faint text-sub tracking-kicker">{t("events.heading")}</p>
        {report.events.items.length === 0 ? (
          <p className="m-0 text-body text-fg-muted" data-testid="reports-events-empty">
            {t("events.empty")}
          </p>
        ) : (
          <ul
            className="@2xl:block @2xl:columns-2 @2xl:gap-x-7 m-0 flex list-none flex-col gap-2 p-0"
            data-testid="reports-events"
          >
            {report.events.items.map((event, index) => (
              <li
                // biome-ignore lint/suspicious/noArrayIndexKey: one kind repeats across a feed, so the position disambiguates; the feed is read-only.
                key={`${event.kind}-${index}`}
                className="@2xl:mb-2 flex flex-wrap items-baseline gap-x-2 break-inside-avoid text-body text-fg"
              >
                <span className="text-fg-faint text-meta tabular-nums">
                  {dateLabel(new Date(event.occurredAt))}
                </span>
                <span>{eventLabel(event, t, pipelineT)}</span>
                {event.jobId in jobTitles ? (
                  event.candidacyId !== null ? (
                    <Link
                      to={`/engagements/${event.jobId}`}
                      className={cn(STANDALONE_LINK_CLASSES, "wrap-anywhere")}
                      data-testid="reports-event-job"
                    >
                      {jobTitles[event.jobId]}
                    </Link>
                  ) : (
                    <span className="wrap-anywhere text-fg-muted" data-testid="reports-event-job">
                      {jobTitles[event.jobId]}
                    </span>
                  )
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {moreCount > 0 ? (
          <p className="m-0 mt-3 text-fg-faint text-sub" data-testid="reports-events-more">
            {t("events.more", { moreCount })}
          </p>
        ) : null}
      </div>
      {highlight !== null ? (
        <aside
          className="rounded-preview bg-surface-2 px-4 py-3.5 text-meta"
          data-testid="reports-highlight"
        >
          <p className="m-0 mb-1.5 text-fg-faint text-sub tracking-kicker">
            {t("highlight.heading")}
          </p>
          {highlight.jobId in jobTitles ? (
            <p
              className="wrap-anywhere m-0 mb-3 text-fg-muted text-meta"
              data-testid="reports-highlight-job"
            >
              {jobTitles[highlight.jobId]}
            </p>
          ) : null}
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {highlightRows.map((row) => (
              <li key={row.key} className="flex items-baseline gap-2 text-body text-fg">
                <span className="text-fg-faint text-meta tabular-nums">
                  {dateLabel(row.occurredAt)}
                </span>
                <span>{row.label}</span>
              </li>
            ))}
          </ul>
          {highlight.candidacyId !== null ? (
            <p className="m-0 mt-3">
              <Link
                to={`/engagements/${highlight.jobId}`}
                className={STANDALONE_LINK_CLASSES}
                data-testid="reports-highlight-link"
              >
                {t("highlight.link")}
              </Link>
            </p>
          ) : null}
        </aside>
      ) : null}
    </div>
  );
}

/** Windowed candidate movement; this section owns the sole period selector. */
function MoveSection({
  report,
  jobTitles,
  hasProfileMaterial,
  timeZone,
}: {
  report: CandidateReport;
  jobTitles: Record<string, string>;
  hasProfileMaterial: boolean;
  timeZone: string;
}) {
  const { t } = useTranslation("reports");
  const breakdown = report.quietBreakdown;
  return (
    <section className="space-y-4" data-testid="reports-move">
      <div className="@container mb-2.5 flex flex-wrap items-baseline gap-2.5">
        <h2 className="m-0 font-bold text-fg text-title">{t("move.heading")}</h2>
        <div className="ml-auto font-normal">
          <WindowPicker current={report.window} />
        </div>
      </div>
      {report.status === "quiet" ? (
        <EmptyState
          title={t("status.quietMove")}
          // Show breakdown copy only when at least one candidacy is active.
          // A genuinely empty profile is a deterministic quiet-period cause.
          description={
            !hasProfileMaterial
              ? t("status.quietNoMaterialNote")
              : breakdown !== null && breakdown.active > 0
                ? t("status.quietBreakdownNote", { activeCount: breakdown.active })
                : t("status.quietNote")
          }
          action={
            <Link
              to={CANDIDATE_HOME_HREF}
              className={STANDALONE_LINK_CLASSES}
              data-testid="reports-quiet-home-link"
            >
              {t("status.quietHomeLink")}
            </Link>
          }
          data-testid="reports-quiet"
        />
      ) : (
        <EventsSection report={report} jobTitles={jobTitles} timeZone={timeZone} />
      )}
    </section>
  );
}

export default function ReportsPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("reports");
  const { market, report, jobTitles, hasProfileMaterial, timeZone } = loaderData;
  const aside = webFragmentData(reportsMarketAsidePoint, loaderData);

  // Paused reports show only the honest mobility-settings recovery path.
  if (report === null || report.status === "paused") {
    return (
      <main className="mx-auto w-full max-w-shell p-6">
        <div className="mx-auto w-full max-w-shell space-y-8">
          <PageHeader title={t("title")} />
          <EmptyState
            title={t("status.pausedTitle")}
            description={t("status.pausedNote")}
            action={
              <Link
                to="/conditions"
                className={STANDALONE_LINK_CLASSES}
                data-testid="reports-paused-settings"
              >
                {t("status.pausedLink")}
              </Link>
            }
            data-testid="reports-paused"
          />
        </div>
      </main>
    );
  }

  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell space-y-8">
        <PageHeader title={t("title")} />

        {market !== null || aside !== undefined ? (
          <MarketSection market={market} aside={aside} timeZone={timeZone} />
        ) : null}

        <MoveSection
          report={report}
          jobTitles={jobTitles}
          hasProfileMaterial={hasProfileMaterial}
          timeZone={timeZone}
        />
      </div>
    </main>
  );
}

// The settings modal opens over this route: a `?settings=`-only URL move
// (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";
