import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Link, Outlet, useLocation } from "react-router";
import {
  candidateErasedLabel,
  DEFAULT_MESSAGE_TAB,
  MESSAGE_TABS,
  messageTabLabels,
  unassignedLabel,
  workStatusLabel,
} from "../components/message-labels";
import { topicOf, topicTitle } from "../components/thread-topic-labels";
import { Chip } from "../components/ui/chip";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { InPageLens } from "../components/in-page-lens";
import { EmptyState } from "../components/ui/empty-state";
import { PageHeader } from "../components/ui/page-header";
import { Pagination, PaginationRange } from "../components/ui/pagination";
import { PersonChip } from "../components/ui/person-chip";
import { LinkTab, LinkTabs } from "../components/ui/tabs";
import { getInstance } from "../i18n/i18next.server";
import { pageCountOf } from "../lib/page-param";
import { outerRedirectWins } from "../lib/outer-redirect";
import { inPageMoveLinkProps, useInPageTabMove } from "../lib/in-page-move";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { formatZonedDateTime } from "../lib/zoned-time";
import { requireFullStaff } from "../org.server";
import { isThreadMine, loadMessageInbox, resolveInboxTab } from "../messages.server";
import { getStaffTimeZone } from "../staff-availability.server";
import type { Route } from "./+types/messages";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * Lists organization threads by latest activity, one numbered page at a time
 * (`?page=N`, clamped into the selected tab's page count). Filtering and
 * counts stay in the database.
 *
 * This route owns the list pane; its child renders the selected thread. A deep
 * link without an explicit tab derives the tab from the thread's assignment.
 * At 980px and below only one pane shows — the selected thread with the way
 * back to its list, or the list when nothing is selected (D-224). From 981px,
 * beside a selected thread, the list's head carries a focus-only skip link to
 * the thread pane, so the keyboard path to the reply box never depends on how
 * many rows the list has (D-231).
 */
export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const url = new URL(request.url);
  const tabParam = url.searchParams.get("tab");
  // Resolve absent and invalid values; run the DB probe only when resolution needs it.
  const hasExplicitTab = (MESSAGE_TABS as readonly string[]).includes(tabParam ?? "");
  const threadMine =
    !hasExplicitTab && params.threadId !== undefined
      ? await isThreadMine(
          { organizationId: session.organizationId },
          params.threadId,
          session.personId,
        )
      : null;
  const tab = resolveInboxTab(tabParam, threadMine);
  const [inbox, timeZone] = await Promise.all([
    loadMessageInbox(
      { organizationId: session.organizationId },
      {
        rawPage: url.searchParams.get("page"),
        ...(tab !== "all" && tab !== "mine" && { status: tab }),
        ...(tab === "mine" && { minePersonId: session.personId }),
        viewerPersonId: session.personId,
      },
    ),
    // Load the viewer's saved zone; the client falls back to the device zone.
    getStaffTimeZone(session.personId),
  ]);
  return {
    metaTitle: t("messages:inbox.metaTitle"),
    entries: inbox.page.entries,
    page: inbox.page.page,
    total: inbox.page.total,
    pageSize: inbox.page.pageSize,
    counts: inbox.counts,
    timeZone,
    tab,
  };
}

/** When this list and its thread both redirect a move, the move follows the list's (lib/outer-redirect). */
export const clientMiddleware: Route.ClientMiddlewareFunction[] = [
  outerRedirectWins("routes/messages"),
];

export default function MessagesPage({ loaderData, params }: Route.ComponentProps) {
  const { t, i18n } = useTranslation("messages");
  const location = useLocation();
  const { entries, tab, page, total, pageSize, counts } = loaderData;
  // A tab or a page turn stays on this route and re-reads the list: an
  // in-page move (`lib/in-page-move.ts`). The list bundle below the rail
  // wears the wait (`InPageLens`) and the pressed tab's underline moves at
  // once. The resolver is total — a `?page=` move names the current tab, an
  // unnamed tab is the default — so every lens move busies the same container.
  // Beside a selected thread the rail's bare `/messages…` targets change the
  // pathname, and that move keeps the root scrim (D-233: same pathname only).
  const move = useInPageTabMove((search) => {
    const requested = new URLSearchParams(search).get("tab");
    return (MESSAGE_TABS as readonly string[]).includes(requested ?? "")
      ? (requested as string)
      : DEFAULT_MESSAGE_TAB;
  });
  const shownTab = move.pendingTab ?? tab;
  // Keep the pathname, including the selected thread, so a page turn never
  // deselects the open thread. Page 1 is the URL without `page`. Beside a
  // selected thread the tab is always named: without it the loader derives
  // the tab from the thread, which need not be the tab being paged.
  const pageHref = (target: number) => {
    const search = new URLSearchParams();
    if (tab !== DEFAULT_MESSAGE_TAB || params.threadId !== undefined) search.set("tab", tab);
    if (target > 1) search.set("page", String(target));
    const query = search.toString();
    return query === "" ? location.pathname : `${location.pathname}?${query}`;
  };
  const deviceTimeZone = useDeviceTimeZone();
  const effectiveTimeZone = loaderData.timeZone ?? deviceTimeZone;
  const dateTimeLabel = (value: string | Date) =>
    formatZonedDateTime(new Date(value), effectiveTimeZone, i18n.language);
  const tabLabels = messageTabLabels(t);
  const selectedThreadId = params.threadId;
  const threadSelected = selectedThreadId !== undefined;
  // The narrow way back lands on the list the wide layout shows beside the
  // thread: the loader's tab and page, on the unselected list's pager rule
  // (the default tab and page 1 stay unwritten). A deep link without a tab got its tab from
  // the thread, so an unassigned thread returns to All.
  const backSearch = new URLSearchParams();
  if (tab !== DEFAULT_MESSAGE_TAB) backSearch.set("tab", tab);
  if (page > 1) backSearch.set("page", String(page));
  const backQuery = backSearch.toString();
  const backHref = backQuery === "" ? "/messages" : `/messages?${backQuery}`;
  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell space-y-5">
        <PageHeader title={t("inbox.title")} />

        {/* The accepted mock splits at 981px and otherwise preserves natural page flow. */}
        <div
          className="grid grid-cols-1 items-start gap-5 min-[981px]:grid-cols-(--inbox-cols)"
          style={{ "--inbox-cols": "400px minmax(0,1fr)" } as CSSProperties}
        >
          <section
            aria-label={t("inbox.title")}
            data-testid="messages-list-pane"
            // Selected below the breakpoint the list folds away: the thread
            // shows alone and no list row stands on the Tab path (D-224).
            // `relative` anchors the focused skip link at the pane's top-left;
            // unfocused it stays absolutely positioned and out of the flow.
            className={cn("relative space-y-2.5", threadSelected && "hidden min-[981px]:block")}
          >
            {/* Focus-only, the shell skip link's shape: beside a selected
                thread it is the stop right after the shell's own skip link and
                lands focus on the thread pane, past every tab and row (D-231).
                A plain anchor: the browser's fragment move focuses the target,
                which the router's `Link` would not do. */}
            {threadSelected ? (
              <a
                href="#thread-pane"
                data-testid="skip-to-thread"
                className={cn(
                  "sr-only focus:not-sr-only focus:absolute focus:top-0 focus:left-0 focus:z-10 focus:rounded-input focus:border focus:border-border focus:bg-surface focus:px-3 focus:py-1.5 focus:text-fg focus:text-meta",
                  FOCUS_RING,
                )}
              >
                {t("inbox.skipToThread")}
              </a>
            ) : null}
            {/* The rail switches `?tab=` on this route and draws no panel, so
                it is the shared `LinkTabs` (README §8), whose trigger constant
                carries the coarse 44 (D-207). The count rides inside the
                label's own sentence, not the `count` slot. */}
            <LinkTabs aria-label={t("inbox.tabsLabel")} data-testid="message-tabs">
              {MESSAGE_TABS.map((candidate) => {
                // Use DB-side aggregate counts, never the current page length.
                const count = candidate === "all" ? counts.total : counts[candidate];
                return (
                  <LinkTab
                    key={candidate}
                    // The default assignment tab uses the canonical bare URL.
                    to={
                      candidate === DEFAULT_MESSAGE_TAB ? "/messages" : `/messages?tab=${candidate}`
                    }
                    data-testid={`tab-${candidate}`}
                    current={shownTab === candidate}
                    {...inPageMoveLinkProps()}
                  >
                    {t("inbox.tabWithCount", {
                      label: tabLabels[candidate],
                      tabCount: String(count),
                    })}
                  </LinkTab>
                );
              })}
            </LinkTabs>

            {/* The lens container: the list bundle or its empty face, busy while
                a lens move reads, with the inline progress past the panel budget. */}
            <InPageLens move={move} data-testid="messages-lens">
              {entries.length === 0 ? (
                <EmptyState
                  title={
                    tab === "mine"
                      ? t("inbox.emptyMine")
                      : tab === "all"
                        ? t("inbox.emptyAll")
                        : t("inbox.emptyTab")
                  }
                  // empty-action-none: When All is empty, wait for the first thread.
                  // Only Mine and the status tabs can link back to All.
                  action={
                    tab === "all" ? null : (
                      <Link
                        to="/messages?tab=all"
                        className={STANDALONE_LINK_CLASSES}
                        data-testid="messages-empty-show-all"
                      >
                        {t("inbox.emptyShowAll")}
                      </Link>
                    )
                  }
                  data-testid="messages-empty"
                />
              ) : (
                // One bundle: the range line and the pager keep their own margins
                // only outside the pane's `space-y-*`.
                <div>
                  <PaginationRange
                    total={total}
                    pageSize={pageSize}
                    page={page}
                    shownCount={entries.length}
                    className="mb-3"
                  />
                  {/* Preserve `tab` and `page` when selecting a thread so the list
                    stays on the same page. */}
                  <ul className="flex list-none flex-col gap-2 p-0" data-testid="messages-list">
                    {entries.map((thread) => {
                      const selected = thread.threadId === selectedThreadId;
                      return (
                        <li key={thread.threadId} data-testid={`thread-${thread.threadId}`}>
                          <Link
                            to={`/messages/${thread.threadId}${location.search}`}
                            data-testid={`thread-link-${thread.threadId}`}
                            aria-current={selected ? "true" : undefined}
                            className={cn(
                              "block space-y-0.5 rounded-preview border px-3.5 py-2.5 text-meta no-underline",
                              selected
                                ? "border-wire-solid bg-wire-tint"
                                : "border-border-soft bg-surface hover:bg-ink-tint",
                              FOCUS_RING,
                            )}
                          >
                            <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                              <span
                                className="wrap-anywhere font-semibold text-body text-fg"
                                data-testid={`candidate-${thread.threadId}`}
                              >
                                {thread.candidateName !== null
                                  ? t("thread.senderPerson", { name: thread.candidateName })
                                  : candidateErasedLabel(t)}
                              </span>
                              {(() => {
                                const topic = topicOf(thread);
                                return topic === null ? null : (
                                  <span
                                    className="wrap-anywhere text-fg-muted text-meta"
                                    data-testid={`inbox-topic-${thread.threadId}`}
                                  >
                                    {topicTitle(t, "messages", topic)}
                                  </span>
                                );
                              })()}
                              {thread.jobId !== null && !thread.jobPublished ? (
                                <Chip tier={2} data-testid={`unpublished-${thread.threadId}`}>
                                  {t("inbox.unpublished")}
                                </Chip>
                              ) : null}
                              <Chip
                                tier={2}
                                className="ml-auto"
                                data-testid={`status-${thread.threadId}`}
                              >
                                {workStatusLabel(t, thread.workstate.status)}
                              </Chip>
                            </span>
                            <span
                              className="block truncate text-fg-muted text-sub"
                              data-testid={`snippet-${thread.threadId}`}
                            >
                              {thread.snippet ?? t("inbox.noMessages")}
                            </span>
                            {/* The candidate asked for another job and no proposal this
                            viewer reads has answered it (D-065): one emphasised sentence,
                            not a chip — an event needing judgement, not a state. */}
                            {thread.proposalRequestedAt != null ? (
                              <span
                                className="block font-semibold text-meta text-wire-text"
                                data-testid={`thread-proposal-requested-${thread.threadId}`}
                              >
                                {t("inbox.proposalRequested")}
                              </span>
                            ) : null}
                            <span className="flex flex-wrap items-center gap-x-2 text-fg-muted text-meta">
                              {thread.latestMessageAt !== null ? (
                                <span>{dateTimeLabel(thread.latestMessageAt)}</span>
                              ) : null}
                              <span data-testid={`assignee-${thread.threadId}`}>
                                {thread.workstate.assigneeName === null ? (
                                  unassignedLabel(t)
                                ) : (
                                  <PersonChip
                                    name={thread.workstate.assigneeName}
                                    avatarUrl={thread.workstate.assigneeAvatarUrl}
                                  />
                                )}
                              </span>
                            </span>
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                  {/* Tab pills above never carry a page (switching = first page). */}
                  <Pagination
                    page={page}
                    pageCount={pageCountOf(total, pageSize)}
                    hrefFor={pageHref}
                    inPageMove
                    className="mt-4"
                  />
                </div>
              )}
            </InPageLens>
          </section>

          <section
            id="thread-pane"
            // The skip link's target, the `#main-content` shape: focusable by
            // script and fragment only, never a Tab stop, and the ring stays
            // off a non-interactive region.
            tabIndex={-1}
            data-testid="thread-pane"
            // Unselected below the breakpoint the empty pane vanishes — the
            // list occupies the whole page.
            className={cn(
              "rounded-card border border-border-soft bg-surface p-5 shadow-card outline-none",
              !threadSelected && "hidden min-[981px]:block",
            )}
          >
            {threadSelected ? (
              <>
                {/* The way back to the folded list, drawn here rather than by
                    the child so a child's 404 boundary keeps it. It hides at
                    the grid's own breakpoint, where the list is alongside. */}
                <p className="mb-3 min-[981px]:hidden">
                  <Link
                    to={backHref}
                    data-testid="back-to-messages"
                    className={cn(STANDALONE_LINK_CLASSES, "text-meta")}
                  >
                    {t("inbox.title")}
                  </Link>
                </p>
                <Outlet />
              </>
            ) : (
              // SSR cannot know the viewport width, so do not auto-select a thread.
              <p className="m-0 text-fg-faint text-sub" data-testid="thread-pane-placeholder">
                {t("inbox.selectThreadPlaceholder")}
              </p>
            )}
          </section>
        </div>
      </div>
    </main>
  );
}

// The staff settings modal opens over this route: a `?settings=`-only URL
// move (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";
