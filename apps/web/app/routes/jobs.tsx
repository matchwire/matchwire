import { JOB_LEDGER_STAGES } from "@matchwire/db";
import { displayRequisitionState } from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { data, Link, useNavigate } from "react-router";
import { candidacyStateLabel } from "../components/candidacy-labels";
import { JobWeekNumbers } from "../components/job-week-numbers";
import { requisitionStateLabel } from "../components/pipeline-labels";
import { progressWorkStateLabel } from "../components/work-state-labels";
import { Banner } from "../components/ui/banner";
import { Chip } from "../components/ui/chip";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { InPageLens } from "../components/in-page-lens";
import { EmptyState } from "../components/ui/empty-state";
import { PageHeader } from "../components/ui/page-header";
import { Pagination, PaginationRange } from "../components/ui/pagination";
import { Select } from "../components/ui/select";
import { LinkTab, LinkTabs } from "../components/ui/tabs";
import { loadJobWeekNumbers } from "../employer-report.server";
import { getInstance } from "../i18n/i18next.server";
import {
  JOBS_PAGE_SIZE,
  type JobsTab,
  jobsListHref,
  jobsOwnerFacetOf,
  jobsOwnerOf,
  jobsTabOf,
  jobsTabOfRow,
  rowMatchesOwner,
} from "../lib/jobs-list-lens";
import { inPageMoveLinkProps, inPageMoveOptions, useInPageTabMove } from "../lib/in-page-move";
import { formatDate } from "../lib/intl-format";
import { clampPage, pageCountOf } from "../lib/page-param";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { presignPersonAvatarUrls } from "../avatar.server";
import { PersonChip } from "../components/ui/person-chip";
import { loadJobLedgerRows } from "../job-board.server";
import { clearMissingJobNoticeHeaders, hasMissingJobNotice } from "../jobs-notice.server";
import { requireFullStaff } from "../org.server";
import type { Route } from "./+types/jobs";

/**
 * Ledger of every job: state tabs (published, draft, ended), the owner
 * lens, fixed match-metric columns, and paging. Rows link to job rooms. All
 * display facts come from `listJobLedgerRows`, and the week's numbers from the
 * report's own reads (`loadJobWeekNumbers`); this route never reaggregates
 * them. A job without a match shows “—” for the considered, never zero.
 */

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const searchParams = new URL(request.url).searchParams;
  const rows = await loadJobLedgerRows(
    { organizationId: session.organizationId },
    session.personId,
  );
  // Filter by owner. The facet is the union of ALL rows'
  // owners; the viewer's entry is aliased to `me`, and the mine axis stays
  // the SQL-derived flag — the viewer's personId never leaves
  // the loader.
  const facet = jobsOwnerFacetOf(rows, session.personId);
  const owner = jobsOwnerOf(searchParams, facet);
  const tab = jobsTabOf(searchParams.get("tab"));
  const tabOfRow = (row: (typeof rows)[number]): JobsTab =>
    jobsTabOfRow({
      requisitionState: row.requisitionState,
      published: row.published,
      hasConvertedHire: row.convertedCount > 0,
    });
  const ownerRows = rows.filter((row) => rowMatchesOwner(row, owner));
  // §6-1 true counts: each tab's total under the CURRENT owner lens — the
  // number a click would show, never the unfiltered group size.
  const counts = { open: 0, draft: 0, closed: 0 };
  for (const row of ownerRows) counts[tabOfRow(row)] += 1;
  const tabRows = ownerRows.filter((row) => tabOfRow(row) === tab);
  const pageCount = pageCountOf(tabRows.length, JOBS_PAGE_SIZE);
  const page = clampPage(searchParams.get("page"), pageCount);
  const start = (page - 1) * JOBS_PAGE_SIZE;
  const visible = tabRows.slice(start, start + JOBS_PAGE_SIZE);
  // Owner chips ride display-resolved views: one batch
  // presign over the VISIBLE page's owners, and the wire keeps carrying no
  // personId — `{ name, avatarUrl }` only.
  const chipAvatarUrls = await presignPersonAvatarUrls(
    visible.flatMap((row) => (row.owners ?? []).map((owner) => owner.personId)),
  );
  const weeks = await loadJobWeekNumbers(
    { organizationId: session.organizationId },
    session.personId,
    visible.flatMap((row) => (row.published && tab === "open" ? [row.jobId] : [])),
  );
  // A job room that could not be shown sent the viewer here with the notice
  // armed: say so once, and clear it so a reload shows the list alone.
  const missingNotice = hasMissingJobNotice(request.headers.get("cookie"));
  const payload = {
    metaTitle: t("jobs:list.metaTitle"),
    missingNotice,
    tab,
    owner,
    facet,
    counts,
    totalCount: rows.length,
    page,
    pageCount,
    summary: { total: tabRows.length, from: start + 1, to: start + visible.length },
    rows: visible.map((row) => ({
      jobId: row.jobId,
      title: row.title,
      published: row.published,
      // Project the shared display state so an unpublished converted job appears
      // filled. This presentation-only value never drives lifecycle decisions.
      displayState: displayRequisitionState({
        requisitionState: row.requisitionState,
        published: row.published,
        hasConvertedHire: row.convertedCount > 0,
      }),
      // Render the canonical stage order as supplied; the component must not
      // define a competing set or order.
      stages: JOB_LEDGER_STAGES.map((stage) => ({ stage, count: row.stageCounts[stage] })),
      lastActivityAt: row.lastActivityAt?.toISOString() ?? null,
      owners:
        row.owners?.map((o) => ({
          name: o.name,
          avatarUrl: chipAvatarUrls.get(o.personId) ?? null,
        })) ?? null,
      convertedCount: row.convertedCount,
      latestHireStartDate: row.latestHireStartDate,
      hasPendingDecisions: row.hasPendingDecisions,
      assigneeOnly: row.assigneeOnly,
      viewerIsAssignee: row.viewerIsAssignee,
      week: weeks.get(row.jobId) ?? null,
    })),
  };
  return missingNotice ? data(payload, { headers: clearMissingJobNoticeHeaders() }) : payload;
}

const LINK_CLASSES = STANDALONE_LINK_CLASSES;
const CREATE_CLASSES = cn(
  "coarse-hit-target inline-flex items-center justify-center rounded-input border border-wire-solid bg-wire-solid px-4 py-1.5 text-body text-wire-on-solid no-underline hover:opacity-90",
  FOCUS_RING,
);
/**
 * The row's three shapes on one DOM (D-223 (b), the D-188 type): a vertical
 * stack below 768, one job in two tiers on the two-column `md` grid from 768
 * (identity | last move, then match | selection — the four columns' minima
 * sum to 905px and never fit the 669px canvas at 768), and the ledger's
 * columns from 1024. A page where no published row carries a weekly number draws
 * the three-column ledger instead (D-223 (a)).
 */
function rowClasses(showMatch: boolean): string {
  return cn(
    "flex flex-col gap-2.5 rounded-row border border-border-soft bg-surface px-card-tight py-3.5 text-fg no-underline shadow-card transition hover:bg-ink-tint motion-reduce:transition-none",
    "md:grid md:grid-cols-jobs-ledger-md md:items-center md:gap-x-5",
    showMatch ? "lg:grid-cols-jobs-ledger" : "lg:grid-cols-jobs-ledger-3",
    FOCUS_RING,
  );
}
const MINE_TOGGLE_CLASSES = cn(
  "coarse-hit-target inline-flex cursor-pointer items-center rounded-full border border-border-soft bg-transparent px-3 py-1 text-fg-muted text-meta hover:bg-ink-tint",
  FOCUS_RING,
);
const MINE_TOGGLE_PRESSED_CLASSES = "border-transparent bg-wire-tint font-semibold text-wire-text";

type LedgerRow = Route.ComponentProps["loaderData"]["rows"][number];

/** Whether the row has anything to tell: a match so far, or a proposal or reply this week. */
function hasWeekNumbers({ week }: LedgerRow): boolean {
  return week !== null && (week.considered !== null || week.interested > 0 || week.replied > 0);
}

/** Formats activity timestamps as locale-aware month/day in the effective zone. */
function monthDay(locale: string, at: Date, timeZone: string): string {
  return formatDate(at, timeZone, locale, { month: "numeric", day: "numeric" });
}

/**
 * Formats a date-only value as year/month/day in UTC without inventing a zone
 * shift. The hire date always carries its year: a filled job's row is read
 * long after the hire, and "8/1" alone cannot say which year's August.
 */
function hireDateOfDateString(locale: string, value: string): string {
  const [year, month, day] = value.split("-").map(Number);
  return formatDate(new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1)), "UTC", locale, {
    year: "numeric",
    month: "numeric",
    day: "numeric",
  });
}

export default function JobsPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("jobs");
  const navigate = useNavigate();
  const { tab, owner, facet, counts, totalCount, page, pageCount, summary } = loaderData;
  // Every lens move on this page — a tab, the owner toggle or select, a page
  // turn — stays on this route and re-reads the ledger: an in-page move
  // (`lib/in-page-move.ts`). The root scrim stays away; the ledger below the
  // rail wears the wait (`InPageLens`), and the pressed tab's underline moves
  // at once. The resolver is total: a `?page=` or `?owner=` move names the
  // current tab, so the same container is busy for it.
  const move = useInPageTabMove((search) => jobsTabOf(new URLSearchParams(search).get("tab")));
  const shownTab = move.pendingTab ?? tab;
  const navigateInPage = (href: string) => navigate(href, inPageMoveOptions());
  const mine = owner === "me";
  // Decide per page (D-223 (a)): the Published tab shows the match column only when
  // at least one visible row has a number to tell, so the numbers R7 aligns
  // vertically stay aligned and a page where nothing has happened yet carries
  // no empty column (§14, D-482). The other tabs keep their
  // column 2 (“—” and the conversion history).
  const showMatch = tab !== "open" || loaderData.rows.some(hasWeekNumbers);
  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell space-y-8">
        <PageHeader
          title={t("list.title")}
          titleAside={
            totalCount > 0 ? (
              <span className="font-normal text-fg-muted text-meta" data-testid="jobs-count">
                {t("list.count", { n: String(totalCount) })}
              </span>
            ) : undefined
          }
          actions={
            /* The page's single primary action creates a new job. */
            <Link to="/jobs/new" data-testid="job-create-link" className={CREATE_CLASSES}>
              {t("list.create")}
            </Link>
          }
        />
        {loaderData.missingNotice ? (
          // Missing, malformed and another organization's job read the same:
          // the notice never says which (the job room's redirect, once).
          <Banner variant="error" data-testid="jobs-missing-notice">
            {t("list.missingNotice")}
          </Banner>
        ) : null}
        {/* URL-driven lenses: state tabs + the owner filter. A tab or owner
            move rebuilds the URL without `page`, so the page resets by
            construction. The tabs are links (no panel is drawn — the ledger
            below IS the lens), so the rail is a LinkTabs, not a tablist. */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <LinkTabs aria-label={t("list.tabsLabel")} className="min-w-0 grow">
            <LinkTab
              to={jobsListHref({ tab: "open", owner })}
              current={shownTab === "open"}
              count={counts.open}
              {...inPageMoveLinkProps()}
              data-testid="jobs-tab-open"
            >
              {t("list.tabOpen")}
            </LinkTab>
            <LinkTab
              to={jobsListHref({ tab: "draft", owner })}
              current={shownTab === "draft"}
              count={counts.draft}
              {...inPageMoveLinkProps()}
              data-testid="jobs-tab-draft"
            >
              {t("list.tabDraft")}
            </LinkTab>
            <LinkTab
              to={jobsListHref({ tab: "closed", owner })}
              current={shownTab === "closed"}
              count={counts.closed}
              {...inPageMoveLinkProps()}
              data-testid="jobs-tab-closed"
            >
              {t("list.tabClosed")}
            </LinkTab>
          </LinkTabs>
          {/* The mine toggle and the owner select read the SAME URL state:
              choosing yourself in the select presses the toggle too. */}
          <button
            type="button"
            aria-pressed={mine}
            onClick={() => navigateInPage(jobsListHref({ tab, owner: mine ? null : "me" }))}
            data-testid="jobs-owner-mine"
            className={cn(MINE_TOGGLE_CLASSES, mine ? MINE_TOGGLE_PRESSED_CLASSES : null)}
          >
            {t("list.mineToggle")}
          </button>
          <Select
            variant="compact"
            aria-label={t("list.ownerSelectLabel")}
            value={owner ?? ""}
            onChange={(event) => {
              const next = event.currentTarget.value;
              navigateInPage(jobsListHref({ tab, owner: next === "" ? null : next }));
            }}
            data-testid="jobs-owner-select"
          >
            <option value="">{t("list.ownerAll")}</option>
            {facet.map((entry) => (
              <option key={entry.value} value={entry.value}>
                {entry.name}
              </option>
            ))}
          </Select>
        </div>
        {/* The lens container: the ledger bundle or its empty face, busy while
            a lens move reads, with the inline progress past the panel budget. */}
        <InPageLens move={move} data-testid="jobs-lens">
          {loaderData.rows.length === 0 ? (
            <LedgerEmptyState tab={tab} owner={owner} totalCount={totalCount} />
          ) : (
            <div>
              <PaginationRange
                total={summary.total}
                pageSize={JOBS_PAGE_SIZE}
                page={page}
                shownCount={loaderData.rows.length}
                className="mb-3"
              />
              <ul className="flex list-none flex-col gap-2.5 p-0" data-testid="jobs-list">
                {loaderData.rows.map((row) => (
                  <li key={row.jobId} data-testid={`job-${row.jobId}`}>
                    {/* The entire row links to its room and contains no nested destination. */}
                    <Link
                      to={`/jobs/${row.jobId}`}
                      data-testid={`job-link-${row.jobId}`}
                      className={rowClasses(showMatch)}
                    >
                      <LedgerRowIdentity row={row} tab={tab} />
                      {showMatch ? <LedgerRowMatch row={row} tab={tab} /> : null}
                      <LedgerRowPipeline row={row} tab={tab} showMatch={showMatch} />
                      <LedgerRowLastMove row={row} />
                    </Link>
                  </li>
                ))}
              </ul>
              {tab === "open" && showMatch ? (
                <p className="m-0 mt-3 text-fg-faint text-sub" data-testid="jobs-week-note">
                  {t("list.weekNote")}
                </p>
              ) : null}
              <Pagination
                page={page}
                pageCount={pageCount}
                hrefFor={(target) => jobsListHref({ tab, owner, page: target })}
                inPageMove
                className="mt-4"
              />
            </div>
          )}
        </InPageLens>
      </div>
    </main>
  );
}

/**
 * The tab-aware empty faces (R9): the whole organization having no job keeps
 * the create door; an owner lens with zero matches offers release; otherwise
 * the tab states its own absence.
 */
function LedgerEmptyState({
  tab,
  owner,
  totalCount,
}: {
  tab: JobsTab;
  owner: string | null;
  totalCount: number;
}) {
  const { t } = useTranslation("jobs");
  if (totalCount === 0) {
    return (
      <EmptyState
        title={t("list.empty")}
        action={
          <Link to="/jobs/new" className={LINK_CLASSES} data-testid="jobs-empty-create-link">
            {t("list.emptyCreateLink")}
          </Link>
        }
        data-testid="jobs-empty"
      />
    );
  }
  if (owner !== null) {
    return (
      <EmptyState
        title={t("list.ownerEmpty")}
        action={
          <Link
            to={jobsListHref({ tab, owner: null })}
            className={LINK_CLASSES}
            data-testid="jobs-owner-show-all"
          >
            {t("list.ownerShowAll")}
          </Link>
        }
        data-testid="jobs-owner-empty"
      />
    );
  }
  const title =
    tab === "open"
      ? t("list.emptyOpen")
      : tab === "draft"
        ? t("list.emptyDraft")
        : t("list.emptyClosed");
  // empty-action-none: the other tabs sit one click away in the always-visible
  // tab rail, and the page's single create action stays in the header — a
  // second door here would duplicate both.
  return <EmptyState title={title} action={null} data-testid="jobs-tab-empty" />;
}

/**
 * Column 1: title, the tab-aware state chips, the shared markers, and owner
 * names. Avoid repeating the tab state (R6). Published shows only
 * the `on_hold` exception, Draft labels drafts, and Ended uses the display state's
 * own label. An unpublished filled row retains the publication status
 * so it cannot be mistaken for a draft.
 */
function LedgerRowIdentity({ row, tab }: { row: LedgerRow; tab: JobsTab }) {
  const { t } = useTranslation("jobs");
  return (
    <span className="flex min-w-0 flex-col gap-1">
      <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <span className="wrap-anywhere font-medium" data-testid={`job-title-${row.jobId}`}>
          {row.title}
        </span>
        {tab === "open" && row.displayState === "on_hold" ? (
          <Chip tier={2} data-testid={`job-requisition-${row.jobId}`}>
            {requisitionStateLabel(t, "on_hold")}
          </Chip>
        ) : null}
        {tab === "draft" ? (
          <Chip tier={2} data-testid={`job-status-${row.jobId}`}>
            {t("status.draft")}
          </Chip>
        ) : null}
        {tab === "closed" ? (
          <>
            <Chip
              tier={row.displayState === "filled" ? 1 : 2}
              data-testid={`job-requisition-${row.jobId}`}
            >
              {requisitionStateLabel(t, row.displayState)}
            </Chip>
            {row.displayState === "filled" && !row.published ? (
              <Chip tier="quiet" data-testid={`job-status-${row.jobId}`}>
                {t("list.postingEnded")}
              </Chip>
            ) : null}
          </>
        ) : null}
        {/* The countless decision marker: job-scoped and viewer-independent —
            the queue's own arm predicates decide it, the registry word names it
            (§11), and numbers stay off the marker by design. */}
        {row.hasPendingDecisions ? (
          <Chip tier={2} data-testid={`job-decision-pending-${row.jobId}`}>
            {progressWorkStateLabel(t, "decision_pending")}
          </Chip>
        ) : null}
        {/* Staff-side confidentiality (ADR-0149): a neutral state chip — the
            row is only ever visible to assignees, or to an admin while the
            job has no active assignee left (the escheat note). */}
        {row.assigneeOnly ? (
          row.viewerIsAssignee ? (
            <Chip tier={2} data-testid={`job-assignee-only-${row.jobId}`}>
              {t("status.assigneeOnly")}
            </Chip>
          ) : (
            <Chip tier="quiet" data-testid={`job-assignee-orphaned-${row.jobId}`}>
              {t("status.assigneeOrphaned")}
            </Chip>
          )
        ) : null}
      </span>
      {row.owners !== null ? (
        // Label + person chips: the mock's avatar+full-name
        // form — no honorific, no joined sentence.
        <span
          className="inline-flex flex-wrap items-center gap-2 text-fg-muted text-sub"
          data-testid={`job-owners-${row.jobId}`}
        >
          {t("list.ownersLabel")}
          {row.owners.map((owner, index) => (
            <PersonChip
              // biome-ignore lint/suspicious/noArrayIndexKey: Only name and avatarUrl reach this static list. Without IDs, reordering or partial updates, position is the only stable key.
              key={index}
              name={owner.name}
              avatarUrl={owner.avatarUrl}
            />
          ))}
        </span>
      ) : null}
    </span>
  );
}

/**
 * Column 2, current matches (R7): this week's three numbers ({@link
 * JobWeekNumbers}); the page drops the column altogether when no row has a
 * number to tell (D-223 (a), see {@link JobsPage}). Filled rows keep
 * the conversion history line. Draft and closed rows show a dash.
 */
function LedgerRowMatch({ row, tab }: { row: LedgerRow; tab: JobsTab }) {
  const { t, i18n } = useTranslation("jobs");
  if (tab !== "open") {
    if (row.displayState === "filled" && row.convertedCount > 0) {
      const stage = candidacyStateLabel(t, "converted");
      const n = String(row.convertedCount);
      return (
        <span className="text-body text-fg" data-testid={`job-history-${row.jobId}`}>
          {row.latestHireStartDate === null
            ? t("list.convertedNoDate", { stage, n })
            : t("list.converted", {
                stage,
                n,
                date: hireDateOfDateString(i18n.language, row.latestHireStartDate),
              })}
        </span>
      );
    }
    return (
      <span className="text-fg-muted text-body" data-testid={`job-match-none-${row.jobId}`}>
        {t("list.metricNone")}
      </span>
    );
  }
  return row.week === null ? null : <JobWeekNumbers jobId={row.jobId} week={row.week} />;
}

/**
 * Column 3, pipeline summary (R8): one line for published jobs only — the non-zero
 * stages in {@link JOB_LEDGER_STAGES} order (zero stages go unsaid), or the
 * all-zero sentence. Other tabs leave the cell empty. On the two-tier `md`
 * grid the sentence is the second tier's right half beside the match cell,
 * or the whole second tier when the page draws no match column.
 */
function LedgerRowPipeline({
  row,
  tab,
  showMatch,
}: {
  row: LedgerRow;
  tab: JobsTab;
  showMatch: boolean;
}) {
  const { t } = useTranslation("jobs");
  if (tab !== "open") return <span aria-hidden="true" className="hidden md:block" />;
  const parts = row.stages
    .filter(({ count }) => count > 0)
    .map(({ stage, count }) =>
      t("list.pipelinePart", { stage: candidacyStateLabel(t, stage), n: String(count) }),
    );
  return (
    <span
      className={cn("text-fg-muted text-sub", showMatch ? null : "md:col-span-2 lg:col-span-1")}
      data-testid={`job-pipeline-${row.jobId}`}
    >
      {parts.length > 0
        ? t("list.pipelineActive", { parts: parts.join(t("list.pipelineSeparator")) })
        : t("list.pipelineNone")}
    </span>
  );
}

/**
 * Column 4: the latest activity date, or “—” when no event exists yet. On
 * the two-tier `md` grid it is pinned to the first tier's right end (the
 * explicit placement is what makes the DOM-later match and selection cells
 * flow into the second tier); from `lg` it flows back to the last column.
 */
function LedgerRowLastMove({ row }: { row: LedgerRow }) {
  const { t, i18n } = useTranslation("jobs");
  const timeZone = useDeviceTimeZone();
  return (
    <span
      className="text-fg-muted text-sub md:col-start-2 md:row-start-1 md:text-right lg:col-start-auto lg:row-start-auto"
      data-testid={`job-last-move-${row.jobId}`}
    >
      {row.lastActivityAt === null
        ? t("list.lastMoveNone")
        : t("list.lastMove", {
            date: monthDay(i18n.language, new Date(row.lastActivityAt), timeZone),
          })}
    </span>
  );
}

// The staff settings modal opens over this route: a `?settings=`-only URL
// move (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";
