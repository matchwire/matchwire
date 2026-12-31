import { STRICT_UUID_PATTERN } from "@matchwire/schema";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { data, Link, redirect, useFetcher } from "react-router";
import {
  evaluationRequestRefusalLabel,
  evaluationRequestStatusLabels,
} from "../components/evaluation-request-labels";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { Chip } from "../components/ui/chip";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { InPageLens } from "../components/in-page-lens";
import { EmptyState } from "../components/ui/empty-state";
import { PageHeader } from "../components/ui/page-header";
import { Pagination, PaginationRange } from "../components/ui/pagination";
import { toast } from "../components/ui/toast";
import { cancelRequest, loadEvaluationRequestsInbox } from "../evaluation-requests.server";
import { getInstance } from "../i18n/i18next.server";
import { pageCountOf } from "../lib/page-param";
import { inPageMoveLinkProps, useInPageTabMove } from "../lib/in-page-move";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { formatZonedDateTime } from "../lib/zoned-time";
import { getStaffTimeZone } from "../staff-availability.server";
import { requireStaffSession } from "../staff-session.server";
import { useSendFailed } from "../lib/use-send-failed";
import { guardTransport } from "../lib/transport-failure";
import type { Route } from "./+types/evaluation-requests";
import { SendFailedBanner } from "../components/ui/send-failed-banner";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

const TABS = ["received", "sent"] as const;
type RequestTab = (typeof TABS)[number];

/**
 * Lists received and sent evaluation requests newest-first, one numbered page
 * at a time (`?page=N`, clamped into the list's page count). Rows use derived
 * status and progress from the choke point; sent, open requests may be
 * cancelled.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireStaffSession(request);
  const { t } = getInstance(context);
  const url = new URL(request.url);
  const tabParam = url.searchParams.get("tab");
  const tab: RequestTab = tabParam === "sent" ? "sent" : "received";
  const [result, timeZone] = await Promise.all([
    loadEvaluationRequestsInbox(
      { organizationId: session.organizationId },
      {
        direction: tab,
        personId: session.personId,
        rawPage: url.searchParams.get("page"),
      },
    ),
    // Load the saved zone; the component falls back to the device zone.
    getStaffTimeZone(session.personId),
  ]);
  return {
    metaTitle: t("evaluationRequests:list.metaTitle"),
    entries: result.entries,
    page: result.page,
    total: result.total,
    pageSize: result.pageSize,
    timeZone,
    tab,
    requested: url.searchParams.get("requested") === "1",
    canceled: url.searchParams.get("canceled") === "1",
  };
}

/** The sent tab's cancel — the requester's (or an admin's) one-shot verb. */
export async function action({ request, context }: Route.ActionArgs) {
  const session = await requireStaffSession(request);
  const { t } = getInstance(context);
  const form = await request.formData();
  if (form.get("_action") !== "cancel") {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  const requestId = form.get("requestId");
  // A tampered (non-UUID) hidden-field id 400s here, never a raw cast error.
  if (typeof requestId !== "string" || !STRICT_UUID_PATTERN.test(requestId)) {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  const result = await cancelRequest(
    { organizationId: session.organizationId },
    { requestId, actorPersonId: session.personId },
  );
  if ("refused" in result) {
    return data({ error: evaluationRequestRefusalLabel(t, result.refused) }, { status: 400 });
  }
  // A `_panel`-marked fetcher post answers JSON — no redirect, so the sent
  // tab's URL (`?page=` included) and scroll survive and revalidation
  // flips the row. The hidden marker rides no-JS native posts too
  // (they receive JSON); the marker-less `?canceled=1`
  // redirect below — its first-page landing included — stays for direct
  // posts without the marker.
  if (form.get("_panel") === "1") return { ok: true as const };
  throw redirect("/evaluation-requests?tab=sent&canceled=1");
}

const LINK_CLASSES = STANDALONE_LINK_CLASSES;
const TAB_PILL_BASE =
  "coarse-hit-target inline-flex items-center rounded-full px-3 py-1 text-meta no-underline";
const LIST_CLASSES = "flex list-none flex-col gap-3 p-0";
const ENTRY_CLASSES = "rounded-card border border-border-soft bg-surface p-5 shadow-card";

export default function EvaluationRequestsPage({ loaderData, actionData }: Route.ComponentProps) {
  const { t, i18n } = useTranslation("evaluationRequests");
  const { entries, tab, page, total, pageSize } = loaderData;
  // A tab pill or a page turn stays on this route and re-reads the list: an
  // in-page move (`lib/in-page-move.ts`). The list bundle below the pills
  // wears the wait (`InPageLens`) and the pressed pill's tint moves at once.
  // The resolver is total — `sent` or `received` — so a `?page=` move busies
  // the same container.
  const move = useInPageTabMove((search) =>
    new URLSearchParams(search).get("tab") === "sent" ? "sent" : "received",
  );
  const shownTab: RequestTab =
    move.pendingTab === "sent" || move.pendingTab === "received" ? move.pendingTab : tab;
  // Page 1 is the URL without `page`; the notice params never ride a page turn.
  const pageHref = (target: number) => {
    const search = new URLSearchParams();
    if (tab === "sent") search.set("tab", tab);
    if (target > 1) search.set("page", String(target));
    const query = search.toString();
    return query === "" ? "/evaluation-requests" : `/evaluation-requests?${query}`;
  };
  const deviceTimeZone = useDeviceTimeZone();
  const effectiveTimeZone = loaderData.timeZone ?? deviceTimeZone;
  const dateTimeLabel = (value: string) =>
    formatZonedDateTime(new Date(value), effectiveTimeZone, i18n.language);
  const statusLabels = evaluationRequestStatusLabels(t);
  const tabLabels: Record<RequestTab, string> = {
    received: t("list.tabReceived"),
    sent: t("list.tabSent"),
  };
  // Submit with `_panel` so revalidation updates the status without losing pagination or
  // scroll position. Ignore data left over from earlier submissions.
  const cancelFetcher = useFetcher<typeof action>();
  const cancelArmed = useRef(false);
  useEffect(() => {
    if (
      cancelFetcher.state === "submitting" ||
      cancelFetcher.data === undefined ||
      !cancelArmed.current
    )
      return;
    cancelArmed.current = false;
    // Success confirms with the existing catalog string (no undo); the
    // `?canceled=1` Banner stays the marker-less leg's display.
    if ("ok" in cancelFetcher.data) {
      toast({ title: t("list.canceled"), variant: "success" });
    }
  }, [cancelFetcher.state, cancelFetcher.data, t]);
  // Fetcher refusals join the existing Banner; `?? actionData` keeps the
  // marker-less leg's display (the candidate-detail merge shape).
  const fetcherError =
    cancelFetcher.data !== undefined && "error" in cancelFetcher.data
      ? cancelFetcher.data.error
      : null;
  const actionError = actionData !== undefined && "error" in actionData ? actionData.error : null;
  const errorText = fetcherError ?? actionError;
  // A cancel cut off before the verdict: its own button is the retry (D-248).
  const sendFailed = useSendFailed(cancelFetcher.state === "idle" ? cancelFetcher.data : undefined);
  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell space-y-5">
        <PageHeader title={t("list.title")} />

        <nav data-testid="request-tabs" className="flex flex-wrap items-center gap-1.5">
          {TABS.map((candidate) => (
            <Link
              key={candidate}
              to={
                candidate === "received" ? "/evaluation-requests" : "/evaluation-requests?tab=sent"
              }
              data-testid={`tab-${candidate}`}
              aria-current={shownTab === candidate ? "page" : undefined}
              {...inPageMoveLinkProps()}
              className={cn(
                TAB_PILL_BASE,
                shownTab === candidate
                  ? "bg-wire-tint font-semibold text-wire-text"
                  : "text-fg-muted hover:bg-ink-tint",
                FOCUS_RING,
              )}
            >
              {tabLabels[candidate]}
            </Link>
          ))}
        </nav>

        {loaderData.requested ? (
          <Banner variant="success" data-testid="request-created-notice">
            {t("list.requested")}
          </Banner>
        ) : null}
        {loaderData.canceled ? (
          <Banner variant="success" data-testid="request-canceled-notice">
            {t("list.canceled")}
          </Banner>
        ) : null}
        {errorText !== null ? (
          <Banner variant="error" data-testid="request-error">
            {errorText}
          </Banner>
        ) : null}
        {sendFailed !== null ? <SendFailedBanner /> : null}

        {/* The lens container: the list bundle or its empty face, busy while a
            lens move reads, with the inline progress past the panel budget. */}
        <InPageLens move={move} data-testid="requests-lens">
          {entries.length === 0 ? (
            <EmptyState
              title={tab === "received" ? t("list.emptyReceived") : t("list.emptySent")}
              // empty-action-none: Others send incoming requests. Staff create outgoing requests elsewhere.
              action={null}
              data-testid="requests-empty"
            />
          ) : (
            // One bundle: the range line and the pager keep their own margins
            // only outside the page's `space-y-*`.
            <div>
              <PaginationRange
                total={total}
                pageSize={pageSize}
                page={page}
                shownCount={entries.length}
                className="mb-3"
              />
              <ul className={LIST_CLASSES} data-testid="requests-list">
                {entries.map((evaluationRequest) => (
                  <li
                    key={evaluationRequest.id}
                    className={ENTRY_CLASSES}
                    data-testid={`request-entry-${evaluationRequest.id}`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      {/* Inert text — the evaluator surface never links into /jobs. */}
                      <span
                        className="wrap-anywhere font-medium text-body text-fg"
                        data-testid={`request-job-${evaluationRequest.id}`}
                      >
                        {evaluationRequest.jobTitle ??
                          (evaluationRequest.agreementId !== null
                            ? t("messages:thread.topicAgreedTerms")
                            : t("list.jobGone"))}
                      </span>
                      <Chip tier={2} data-testid={`request-status-${evaluationRequest.id}`}>
                        {statusLabels[evaluationRequest.status]}
                      </Chip>
                      <Chip tier={2} data-testid={`request-progress-${evaluationRequest.id}`}>
                        {t("list.progress", {
                          evaluated: String(evaluationRequest.evaluatedCount),
                          total: String(evaluationRequest.itemCount),
                        })}
                      </Chip>
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-fg-muted text-meta">
                      <span data-testid={`request-counterpart-${evaluationRequest.id}`}>
                        {tab === "received"
                          ? evaluationRequest.origin === "interview"
                            ? t("detail.workflowRequester")
                            : t("list.requester", {
                                name: evaluationRequest.requesterName ?? t("list.unknownMember"),
                              })
                          : t("list.evaluator", {
                              name: evaluationRequest.evaluatorName ?? t("list.unknownMember"),
                            })}
                      </span>
                      <span className="text-fg-faint text-sub">
                        {t("list.requestedAt", {
                          date: dateTimeLabel(evaluationRequest.createdAt),
                        })}
                      </span>
                    </div>
                    <div className="mt-3 flex flex-wrap items-center gap-3">
                      <Link
                        to={`/evaluation-requests/${evaluationRequest.id}`}
                        data-testid={`request-detail-link-${evaluationRequest.id}`}
                        className={cn(LINK_CLASSES, "font-medium text-meta")}
                      >
                        {t("list.detailLink")}
                      </Link>
                      {tab === "sent" && evaluationRequest.status === "open" ? (
                        <cancelFetcher.Form
                          method="post"
                          className="inline-flex"
                          onSubmit={() => {
                            cancelArmed.current = true;
                          }}
                        >
                          <input type="hidden" name="_action" value="cancel" />
                          <input type="hidden" name="requestId" value={evaluationRequest.id} />
                          <input type="hidden" name="_panel" value="1" />
                          <Button
                            type="submit"
                            size="sm"
                            variant="danger"
                            data-testid={`request-cancel-${evaluationRequest.id}`}
                          >
                            {t("list.cancel")}
                          </Button>
                        </cancelFetcher.Form>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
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
