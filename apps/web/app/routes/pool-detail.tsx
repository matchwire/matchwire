import type { PoolWorkStateCounts } from "@matchwire/db";
import {
  EVALUATION_GRADES,
  EVALUATION_REQUEST_ITEMS_MAX,
  STRICT_UUID_PATTERN,
  type WorkStateFilter,
} from "@matchwire/schema";
import type { TFunction } from "i18next";
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  data,
  Form,
  Link,
  redirect,
  type ShouldRevalidateFunction,
  useFetcher,
  useSearchParams,
} from "react-router";
import { evaluationRefusalLabel } from "../components/evaluation-labels";
import { EvaluationRequestFormFields } from "../components/evaluation-request-form";
import {
  evaluationRequestRefusalLabel,
  pendingEvaluatorLabel,
} from "../components/evaluation-request-labels";
import { mobilityLabel, sideJobDesireLabel } from "../components/intent-labels";
import { locationPreferenceLabel } from "../components/location-labels";
import { salaryRangeLabel } from "../components/salary-labels";
import { poolKindLabel, poolRefusalLabel } from "../components/talent-pool-labels";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import { Chip } from "../components/ui/chip";
import { ProgressWorkStateChip } from "../components/work-state-chip";
import { workStateFilterOf, workStateFilters } from "../components/work-state-labels";
import { cn, STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "../components/ui/disclosure";
import { EmptyState } from "../components/ui/empty-state";
import { PageHeader } from "../components/ui/page-header";
import { toast, type ToastOptions, UNDO_TOAST_MS } from "../components/ui/toast";
import { ListDetailPanel } from "../components/list-detail-panel";
import { panelOpenHref } from "../components/panel-params";
import { pageRailHeight } from "../lib/page-rail-height";
import { shouldRevalidateIgnoringSelection } from "../lib/selection-revalidate";
import { isSettingsOnlyChange } from "../lib/settings-revalidate";
import {
  createEvaluationRequest,
  loadEvaluationRequestForm,
  loadOpenEvaluationRequests,
} from "../evaluation-requests.server";
import { saveEvaluation } from "../evaluations.server";
import { loadProgressChips } from "../work-states.server";
import { getInstance } from "../i18n/i18next.server";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { formatZonedShortDate } from "../lib/zoned-time";
import { requireFullStaff } from "../org.server";
import { addMember, loadPoolDetail, removeMember } from "../pools.server";
import { signOutStaffHeaders } from "../staff-session.server";
import { useSendFailed } from "../lib/use-send-failed";
import type { Route } from "./+types/pool-detail";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { isTransportFailed, guardTransport } from "../lib/transport-failure";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * The pool workspace shows the member list and the bulk action in
 * the body, the pool's facts on the rail. The
 * loader records one impression per displayed card through
 * `listPoolMembersForViewer` (ADR-0072 — unchanged delegation), and typed
 * refusals become form errors rather than server errors. The auto-add rule
 * card that once shared this page is retired (ADR-0141), and its stored
 * state went with migration 0197: `manual` is the whole provenance
 * vocabulary, so member rows carry no provenance chip and the rail no
 * breakdown by source (D-053).
 */
/**
 * URL-selection cap: mirrors the server render cap (`POOL_MEMBER_CAP` in
 * `pools.server.ts` — a server-only module, so the value is restated here for
 * the client bundle): the shown list never exceeds it, so a longer handmade
 * `?selected=` list is noise, not a selection.
 */
const SELECTED_URL_CAP = 50;

/** Parse `?selected=` into the canonical selection: UUID-valid, deduped, capped. */
function parseSelected(searchParams: URLSearchParams): string[] {
  const valid = searchParams.getAll("selected").filter((value) => STRICT_UUID_PATTERN.test(value));
  return [...new Set(valid)].slice(0, SELECTED_URL_CAP);
}

/** Filter value → the ledger count field that previews it (`all` previews everyone). */
const FILTER_COUNT_KEYS = {
  all: "members",
  unevaluated: "unevaluated",
  evaluated: "evaluated",
  considering: "considering",
  in_contact: "inContact",
  decision_pending: "decisionPending",
} as const satisfies Record<WorkStateFilter, keyof PoolWorkStateCounts>;

export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const orgContext = { organizationId: session.organizationId };
  const filter = workStateFilterOf(new URL(request.url).searchParams.get("filter"));
  const detail = await loadPoolDetail(orgContext, {
    poolId: params.poolId,
    viewerPersonId: session.personId,
    filter,
  });
  if (detail === null) {
    throw redirect("/org/signin", { headers: await signOutStaffHeaders(request) });
  }
  // Map every typed refusal to the same 404 to avoid an existence oracle.
  if ("refused" in detail) {
    throw data(t("candidates:poolDetail.notFound"), { status: 404 });
  }
  const shownMemberIds = detail.members.map((member) => member.personId);
  // Independent bounded reads over the SHOWN rows only (the render-capped
  // set): pending requests (read-only, adds no impression) and the
  // row chips' progress flags (organization-wide scope, any of the org's
  // jobs), alongside the request form.
  const [requestForm, openRequests, progressChips] = await Promise.all([
    loadEvaluationRequestForm(orgContext, session.personId),
    loadOpenEvaluationRequests(orgContext, shownMemberIds, session.personId),
    loadProgressChips(orgContext, shownMemberIds, { personId: session.personId }),
  ]);
  const pool =
    detail.pool.kind === "watchlist"
      ? { ...detail.pool, name: t("candidates:pools.watchlistRow") }
      : detail.pool;
  return {
    ...detail,
    pool,
    metaTitle: t("candidates:poolDetail.metaTitle", { poolName: pool.name }),
    requestForm,
    openRequests,
    progressChips,
  };
}

/**
 * Selection-layer moves (`?selected=` toggles, `?panel=` open/walk/close)
 * leave the shown member list unchanged, so re-running the loader would
 * re-log the SAME exposure set on every interaction (ADR-0072: logged ≡
 * shown) and lag the UI by a data roundtrip. The shared predicate skips
 * those; everything else (filter moves, actions, reloads) keeps the default —
 * except a `?settings=`-only move (the staff settings modal opening over
 * this list), which is overlay state and fuels no loader either.
 */
export const shouldRevalidate: ShouldRevalidateFunction = (args) => {
  // A send cut off before the verdict changed nothing on the server, and in
  // an outage the re-read would fail and replace the face (D-248).
  if (args.formMethod !== undefined && isTransportFailed(args.actionResult)) return false;
  const isSettingsOnlyMove =
    args.formMethod === undefined &&
    args.currentUrl.href !== args.nextUrl.href &&
    isSettingsOnlyChange(args.currentUrl, args.nextUrl);
  if (isSettingsOnlyMove) {
    return false;
  }
  return shouldRevalidateIgnoringSelection(args);
};

function sanitizedFilter(form: FormData) {
  const roundTrippedFilter =
    typeof form.get("filter") === "string" ? (form.get("filter") as string) : null;
  const filter = workStateFilterOf(roundTrippedFilter);
  return filter;
}

export async function action({ request, params, context }: Route.ActionArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const orgContext = { organizationId: session.organizationId };
  const form = await request.formData();
  const intent = form.get("_action");
  const poolId = params.poolId;

  // Route quick grades through the canonical evaluation writer so its merge
  // semantics preserve any existing evaluator comment.
  if (intent === "evaluate-grade") {
    const rawPersonId = form.get("personId");
    const personId = typeof rawPersonId === "string" ? rawPersonId : "";
    // A `_panel`-marked fetcher post answers JSON — no redirect, so the
    // URL (`?filter=`/`?selected=`), checks and scroll stay untouched and
    // revalidation refreshes the row. Marker-less posts keep the sanitized
    // redirect round-trip below.
    const panelMode = form.get("_panel") === "1";
    // Sanitize the round-tripped filter BEFORE it lands in the redirect URL
    // (a forged hidden-input value must never reach the address bar).
    const filter = sanitizedFilter(form);
    // The selection rides the same round trip (the URL is its truth — a
    // quick grade must not wipe an in-progress bulk hand), sanitized like
    // the filter: UUID-validated, deduped, capped.
    const backParams = new URLSearchParams();
    if (filter !== "all") backParams.set("filter", filter);
    const roundTrippedSelection = form
      .getAll("selected")
      .filter((value): value is string => typeof value === "string");
    for (const id of parseSelected(
      new URLSearchParams(roundTrippedSelection.map((value) => ["selected", value])),
    )) {
      backParams.append("selected", id);
    }
    const backQuery = backParams.toString();
    const back = `/pools/${poolId}${backQuery === "" ? "" : `?${backQuery}`}`;
    // Accept exactly the shared grade vocabulary plus "clear" — the button
    // row and this gate both derive from EVALUATION_GRADES (one definition).
    const rawGrade = form.get("grade");
    const grade = EVALUATION_GRADES.find((value) => value === rawGrade);
    if (grade === undefined && rawGrade !== "clear") {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await saveEvaluation(
      orgContext,
      { personId: session.personId },
      { personId, grade: grade ?? null },
    );
    if ("refused" in result) {
      return data({ error: evaluationRefusalLabel(t, result.refused) }, { status: 400 });
    }
    if (panelMode) return { ok: true as const };
    throw redirect(back);
  }

  // Bulk evaluation requests route selected members through the single
  // requestEvaluation writer; typed refusals → 400 form errors, never 500.
  if (intent === "request-evaluation") {
    const personIds = form
      .getAll("personIds")
      .filter((value): value is string => typeof value === "string")
      .filter((value) => STRICT_UUID_PATTERN.test(value));
    if (personIds.length === 0) {
      return data({ error: t("evaluationRequests:form.membersRequired") }, { status: 400 });
    }
    if (personIds.length > EVALUATION_REQUEST_ITEMS_MAX) {
      return data({ error: t("evaluationRequests:form.tooManyMembers") }, { status: 400 });
    }
    const evaluatorPersonId = form.get("evaluatorPersonId");
    if (typeof evaluatorPersonId !== "string" || !STRICT_UUID_PATTERN.test(evaluatorPersonId)) {
      return data({ error: t("evaluationRequests:form.evaluatorRequired") }, { status: 400 });
    }
    const jobId = form.get("jobId");
    if (typeof jobId !== "string" || !STRICT_UUID_PATTERN.test(jobId)) {
      return data({ error: t("evaluationRequests:form.jobRequired") }, { status: 400 });
    }
    const result = await createEvaluationRequest(orgContext, {
      requesterPersonId: session.personId,
      evaluatorPersonId,
      jobId,
      personIds,
    });
    if ("refused" in result) {
      return data({ error: evaluationRequestRefusalLabel(t, result.refused) }, { status: 400 });
    }
    throw redirect("/evaluation-requests?tab=sent&requested=1");
  }

  // The remove hand answers the fetcher (no redirect) with the removed
  // member's identity — the undo toast's restore payload (the
  // company.tsx fact-deletion pattern).
  if (intent === "remove-member") {
    const personId = form.get("personId");
    const rawName = form.get("name");
    const result = await removeMember(orgContext, {
      poolId,
      personId: typeof personId === "string" ? personId : "",
    });
    if ("refused" in result) {
      return data({ error: poolRefusalLabel(t, result.refused) }, { status: 400 });
    }
    return {
      ok: true as const,
      removed: {
        personId: typeof personId === "string" ? personId : "",
        name: typeof rawName === "string" ? rawName : "",
      },
    };
  }

  // Undo adds the person back through the same path as Add.
  if (intent === "undo-remove-member") {
    const personId = form.get("personId");
    const result = await addMember(orgContext, {
      poolId,
      personId: typeof personId === "string" ? personId : "",
    });
    if ("refused" in result) {
      return data({ error: poolRefusalLabel(t, result.refused) }, { status: 400 });
    }
    return { ok: true as const, restored: true as const };
  }

  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

const LINK_CLASSES = STANDALONE_LINK_CLASSES;
const SECTION_HEADING_CLASSES = "mb-2.5 font-bold text-fg text-title";
const CARD_CLASSES = "rounded-card border border-border-soft bg-surface p-5 shadow-card";

/** The removed member the undo toast retains — its identity. */
export type RemovedMember = {
  personId: string;
  name: string;
};

/**
 * Builds the undo toast for a removed member (mock scenario Q —
 * removal confirmation with Undo). Exported for tests.
 */
export function removedToastOptions(
  t: TFunction,
  removed: RemovedMember,
  onUndo: () => void,
): ToastOptions {
  return {
    title: t("candidates:poolDetail.removedToast", { name: removed.name }),
    variant: "success",
    durationMs: UNDO_TOAST_MS,
    action: { label: t("common:action.undo"), onClick: onUndo },
  };
}

/** Maps the retained payload to the `undo-remove-member` POST. */
export function undoRemoveMemberFields(removed: RemovedMember): Record<string, string> {
  return { _action: "undo-remove-member", personId: removed.personId };
}

export default function PoolDetailPage({ loaderData, actionData }: Route.ComponentProps) {
  const { t, i18n } = useTranslation("candidates");
  const {
    pool,
    members,
    evaluations,
    filter,
    filterCounts,
    requestForm,
    openRequests,
    progressChips,
  } = loaderData;
  const deviceTimeZone = useDeviceTimeZone();

  // The remove hand rides fetchers: the action answers with the
  // removed member (no redirect), an effect raises the undo
  // toast, and Undo posts the reverse intent through its own fetcher.
  // Armed refs (the engagement-detail pattern) keep revalidation from
  // re-firing the toast on stale fetcher data.
  const removeFetcher = useFetcher<typeof action>();
  const undoFetcher = useFetcher<typeof action>();
  // Quick grades ride the same shape: a `_panel`-marked fetcher post keeps
  // URL, checks and scroll untouched; the row updates through revalidation
  // and only a typed refusal surfaces (as an error toast).
  const gradeFetcher = useFetcher<typeof action>();
  const removeArmed = useRef(false);
  const undoArmed = useRef(false);
  const gradeArmed = useRef(false);

  useEffect(() => {
    // Arm as soon as the action returns; waiting for idle loses the race to
    // revalidation.
    if (
      removeFetcher.state === "submitting" ||
      removeFetcher.data === undefined ||
      !removeArmed.current
    ) {
      return;
    }
    removeArmed.current = false;
    const result = removeFetcher.data;
    if ("error" in result) {
      toast({ title: result.error, variant: "error" });
      return;
    }
    if (!("removed" in result) || result.removed === undefined) return;
    const removed = result.removed;
    toast(
      removedToastOptions(t, removed, () => {
        undoArmed.current = true;
        undoFetcher.submit(undoRemoveMemberFields(removed), { method: "post" });
      }),
    );
  }, [removeFetcher.state, removeFetcher.data, t, undoFetcher]);

  useEffect(() => {
    if (
      undoFetcher.state === "submitting" ||
      undoFetcher.data === undefined ||
      !undoArmed.current
    ) {
      return;
    }
    undoArmed.current = false;
    // Success needs no toast — revalidation restores the member row; a typed
    // refusal surfaces as an error toast.
    if ("error" in undoFetcher.data) {
      toast({ title: undoFetcher.data.error, variant: "error" });
    }
  }, [undoFetcher.state, undoFetcher.data]);

  useEffect(() => {
    if (
      gradeFetcher.state === "submitting" ||
      gradeFetcher.data === undefined ||
      !gradeArmed.current
    ) {
      return;
    }
    gradeArmed.current = false;
    // Success needs no toast — the row's grade chip updates in place.
    if ("error" in gradeFetcher.data) {
      toast({ title: gradeFetcher.data.error, variant: "error" });
    }
  }, [gradeFetcher.state, gradeFetcher.data]);
  const errored = actionData !== undefined && "error" in actionData;
  // A send cut off before the verdict keeps the selection and the request
  // card; the pressed hand is the retry (D-248).
  const sendFailed = useSendFailed(actionData);

  // The bulk hand: row checkboxes are the ONE selection surface; the request
  // card posts the selection as hidden entries through the single writer.
  // The selection's truth is the URL — repeated `?selected=` params
  // (UUID-validated, deduped, capped at the render cap) survive reload,
  // share, and back. Selection toggles REPLACE the history entry (a
  // selection is not a place); filter moves PUSH (a view change is).
  const [searchParams, setSearchParams] = useSearchParams();
  const urlSelected = useMemo(() => parseSelected(searchParams), [searchParams]);
  // The local mirror paints the toggle INSTANTLY (a URL navigation resolves a
  // beat later); the URL stays the durable truth, and external moves
  // (back/forward, filter links) re-seed the mirror below.
  const [selected, setSelected] = useState<string[]>(urlSelected);
  useEffect(() => {
    setSelected(urlSelected);
  }, [urlSelected]);
  const [bulkOpen, setBulkOpen] = useState(false);
  // An emptied selection folds the request card with the band (D-198): the
  // band exists only while someone is selected, and the card only under it.
  useEffect(() => {
    if (urlSelected.length === 0) setBulkOpen(false);
  }, [urlSelected]);
  const writeSelected = (next: string[]) => {
    const capped = [...new Set(next)].slice(0, SELECTED_URL_CAP);
    setSelected(capped);
    if (capped.length === 0) setBulkOpen(false);
    setSearchParams(
      (previous) => {
        const params = new URLSearchParams(previous);
        params.delete("selected");
        for (const id of capped) {
          params.append("selected", id);
        }
        return params;
      },
      { replace: true, preventScrollReset: true },
    );
  };
  const toggleSelected = (personId: string, on: boolean) => {
    writeSelected(
      on ? [...new Set([...selected, personId])] : selected.filter((id) => id !== personId),
    );
  };

  // The member door: the row opens the candidate panel over
  // this list — the whole current search string rides along, push history
  // (back closes), scroll pinned. The standalone room stays reachable
  // through the panel's link to open the full page.
  const memberDoorHref = (personId: string) =>
    panelOpenHref(`/pools/${pool.id}`, searchParams, personId);
  // Filter moves carry the current selection (and PUSH — see the selection
  // comment above); `all` keeps the canonical bare URL.
  const filterHref = (value: WorkStateFilter) => {
    const params = new URLSearchParams();
    if (value !== "all") params.set("filter", value);
    for (const id of selected) params.append("selected", id);
    const qs = params.toString();
    return `/pools/${pool.id}${qs === "" ? "" : `?${qs}`}`;
  };
  const canRequest = requestForm.members.length > 0 && requestForm.jobs.length > 0;

  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell">
        <PageHeader
          className="mb-5"
          breadcrumbs={[
            // Back to the on-hand lens — the pool list's home.
            { label: t("pools.title"), href: "/pools", testId: "back-to-pools" },
            { label: pool.name },
          ]}
          title={<span data-testid="pool-name">{pool.name}</span>}
          description={
            <span className="inline-flex flex-wrap items-center gap-2">
              {/* The label can carry a job's title: it folds inside the chip (D-317). */}
              <Chip tier={2} wrap className="wrap-anywhere" data-testid="pool-kind">
                {poolKindLabel(t, pool.kind, pool.jobTitle)}
              </Chip>
              <span data-testid="pool-member-count">
                {t("poolDetail.memberCount", { members: pool.aggregates.members })}
              </span>
            </span>
          }
        />

        <p className="m-0 mb-5 flex flex-wrap items-center gap-2" data-testid="member-filters">
          {workStateFilters(t).map((entry) => {
            // §6-1 static counts: the option's TRUE total from the loader's own
            // ledger pass — the option preview IS the result preview, because
            // the options are immediately-applied links.
            const count = filterCounts[FILTER_COUNT_KEYS[entry.value]];
            const selected = entry.value === filter;
            const label = (
              <>
                {entry.label}{" "}
                {/* On the selected chip the count inherits the chip's own text
                    colour: the faint grey fails AA on the wire tint (§4). */}
                <span
                  className={selected ? undefined : "text-fg-faint"}
                  data-testid={`filter-count-${entry.value}`}
                >
                  ({count})
                </span>
              </>
            );
            return selected ? (
              <Chip tier={1} key={entry.value} data-testid={`filter-${entry.value}`}>
                {label}
              </Chip>
            ) : (
              <Link
                key={entry.value}
                to={filterHref(entry.value)}
                data-testid={`filter-${entry.value}`}
                className={cn(LINK_CLASSES, "text-meta")}
              >
                {/* One inline child: the link is a flex box now (D-212), and a
                    flex box drops the whitespace-only text between the word
                    and the count span — the space must stay visible. */}
                <span>{label}</span>
              </Link>
            );
          })}
        </p>

        {errored ? (
          <Banner variant="error" data-testid="pool-error">
            {actionData.error}
          </Banner>
        ) : null}
        {sendFailed !== null ? <SendFailedBanner /> : null}

        <div
          className="grid grid-cols-1 items-start gap-5 min-[981px]:grid-cols-(--pool-cols)"
          style={{ "--pool-cols": "minmax(0,1fr) 360px" } as CSSProperties}
        >
          <div className="min-w-0 space-y-3">
            {/* Bulk action: select rows and request evaluations together.
              The band appears only with a selection (the Table grammar's
              BulkActionBar, D-198) and never seats a disabled button
              (SAFE-07): with nobody selected a quiet line says what
              selecting does — or why no request can be made; with no
              members the empty state below already speaks. */}
            <Disclosure open={bulkOpen} onOpenChange={setBulkOpen} className="space-y-3">
              {members.length === 0 ? null : selected.length === 0 ? (
                <p className="text-fg-faint text-sub" data-testid="bulk-hint">
                  {canRequest ? t("poolDetail.bulkHint") : t("poolDetail.bulkNoJob")}
                </p>
              ) : (
                <div
                  className="flex flex-wrap items-center gap-3 rounded-row border border-border-soft bg-surface px-4 py-3 shadow-card"
                  data-testid="bulk-bar"
                >
                  <span className="text-fg-muted text-sub" data-testid="bulk-count">
                    {t("poolDetail.bulkSelected", { selected: selected.length })}
                  </span>
                  {canRequest ? (
                    <DisclosureTrigger asChild>
                      <Button
                        type="button"
                        size="sm"
                        variant="solid"
                        data-testid="bulk-request-toggle"
                      >
                        {t("poolDetail.bulkRequest")}
                      </Button>
                    </DisclosureTrigger>
                  ) : (
                    <span className="text-fg-muted text-sub" data-testid="bulk-no-job">
                      {t("poolDetail.bulkNoJob")}
                    </span>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      writeSelected([]);
                      setBulkOpen(false);
                    }}
                    data-testid="bulk-clear"
                  >
                    {t("poolDetail.bulkClearSelection")}
                  </Button>
                </div>
              )}

              <DisclosureContent>
                {bulkOpen && selected.length > 0 && canRequest ? (
                  <Form
                    method="post"
                    className={cn(CARD_CLASSES, "flex flex-col gap-4")}
                    data-testid="request-evaluation-form"
                  >
                    <input type="hidden" name="_action" value="request-evaluation" />
                    {selected.map((personId) => (
                      <input key={personId} type="hidden" name="personIds" value={personId} />
                    ))}
                    <p className="m-0 font-semibold text-fg-muted text-meta">
                      {t("poolDetail.bulkCardHeading", { selected: selected.length })}
                    </p>
                    <EvaluationRequestFormFields
                      members={requestForm.members}
                      jobs={requestForm.jobs}
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <Button type="submit" variant="solid" data-testid="request-evaluation-submit">
                        {t("poolDetail.bulkRequest")}
                      </Button>{" "}
                      <Button
                        type="button"
                        onClick={() => setBulkOpen(false)}
                        data-testid="bulk-cancel"
                      >
                        {t("common:action.cancel")}
                      </Button>{" "}
                      {/* The honest cap line — the choke's number, verbatim. */}
                      <span className="text-fg-faint text-sub" data-testid="bulk-max-note">
                        {t("poolDetail.bulkMax", { max: String(EVALUATION_REQUEST_ITEMS_MAX) })}
                      </span>
                    </div>
                  </Form>
                ) : null}
              </DisclosureContent>
            </Disclosure>

            <section className="space-y-3">
              <h2 className={SECTION_HEADING_CLASSES}>{t("poolDetail.membersHeading")}</h2>
              {members.length === 0 ? (
                <EmptyState
                  title={t("poolDetail.membersEmpty")}
                  // empty-action-none: The form on this page already offers Add.
                  action={null}
                  data-testid="members-empty"
                />
              ) : (
                <ul className="flex list-none flex-col gap-2.5 p-0" data-testid="members-list">
                  {members.map((member) => {
                    const salary =
                      member.card.desiredSalaries === undefined
                        ? null
                        : member.card.desiredSalaries
                            .map((row) => salaryRangeLabel(t, i18n.language, row))
                            .join(t("common:separator.list"));
                    const locations = member.card.desiredLocations
                      ?.map((value) => locationPreferenceLabel(t, i18n.language, value))
                      .join(t("common:separator.list"));
                    const evaluation = evaluations[member.personId];
                    const pending = openRequests[member.personId];
                    return (
                      <li
                        key={member.personId}
                        className="flex items-start gap-3 rounded-row border border-border-soft bg-surface px-4 py-3.5 shadow-card"
                        data-testid={`member-${member.personId}`}
                      >
                        <Checkbox
                          className="mt-1"
                          checked={selected.includes(member.personId)}
                          onChange={(event) =>
                            toggleSelected(member.personId, event.currentTarget.checked)
                          }
                          aria-label={t("poolDetail.selectMember", { name: member.card.name })}
                          data-testid={`member-select-${member.personId}`}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-baseline gap-2.5">
                            <Link
                              to={memberDoorHref(member.personId)}
                              preventScrollReset
                              className={cn(LINK_CLASSES, "wrap-anywhere font-semibold")}
                              data-testid={`member-door-${member.personId}`}
                            >
                              {member.card.name}
                            </Link>{" "}
                            {/* Evaluation badges are organization-internal and never candidate-visible. */}
                            {evaluation !== undefined && evaluation.grade !== null ? (
                              <Chip tier={2} data-testid={`member-grade-${member.personId}`}>
                                {t("card.evaluationGrade", { grade: evaluation.grade })}
                              </Chip>
                            ) : null}{" "}
                            <ProgressWorkStateChip
                              state={progressChips[member.personId]}
                              personId={member.personId}
                            />{" "}
                            <span
                              className="text-fg-faint text-sub"
                              data-testid={`member-added-${member.personId}`}
                            >
                              {t("poolDetail.addedAt", {
                                date: formatZonedShortDate(
                                  new Date(member.addedAt),
                                  deviceTimeZone,
                                  i18n.language,
                                ),
                              })}
                            </span>
                          </div>
                          <div className="mt-1.5 flex flex-wrap items-center gap-2">
                            <span
                              className="wrap-anywhere text-fg-faint text-sub"
                              data-testid={`member-skills-${member.personId}`}
                            >
                              {member.card.skills.slice(0, 5).join(" / ")}
                              {locations !== undefined && locations !== ""
                                ? t("card.desiredLocationsPart", { locations })
                                : ""}
                              {salary !== null ? t("card.desiredSalaryPart", { salary }) : ""}
                            </span>{" "}
                            {member.card.intent !== undefined ? (
                              <Chip tier={1} wrap data-testid={`member-intent-${member.personId}`}>
                                {t("card.intent", {
                                  mobility: mobilityLabel(t, member.card.intent.mobility),
                                })}
                                {member.card.intent.sideJobDesire !== undefined
                                  ? t("card.intentSideJobPart", {
                                      sideJob: sideJobDesireLabel(
                                        t,
                                        member.card.intent.sideJobDesire,
                                      ),
                                    })
                                  : ""}
                              </Chip>
                            ) : null}
                          </div>
                          <div className="mt-2 flex flex-wrap items-center gap-2">
                            {/* Quick grades: the button row derives from EVALUATION_GRADES — the same single definition the action gate reads.
                                The `_panel` marker makes the post a fetcher write: no redirect, so filter/selected need no round-trip inputs. */}
                            <gradeFetcher.Form
                              method="post"
                              className="inline-flex flex-wrap gap-2"
                              onSubmit={() => {
                                gradeArmed.current = true;
                              }}
                            >
                              <input type="hidden" name="_action" value="evaluate-grade" />
                              <input type="hidden" name="personId" value={member.personId} />
                              <input type="hidden" name="_panel" value="1" />
                              {EVALUATION_GRADES.map((grade) => (
                                <Button
                                  key={grade}
                                  type="submit"
                                  size="xs"
                                  name="grade"
                                  value={grade}
                                  data-testid={`member-grade-${grade.toLowerCase()}-${member.personId}`}
                                >
                                  {t("poolDetail.gradeAs", { grade })}
                                </Button>
                              ))}{" "}
                              <Button
                                type="submit"
                                size="xs"
                                name="grade"
                                value="clear"
                                data-testid={`member-grade-clear-${member.personId}`}
                              >
                                {t("poolDetail.gradeClear")}
                              </Button>
                            </gradeFetcher.Form>{" "}
                            {/* Pending requests (mock scenario Q): the newest open
                              request stays visible on the row — the chip IS
                              the link to sent requests. Organization-internal, like
                              the grade badge; never candidate-visible. */}
                            {pending !== undefined ? (
                              <Link
                                to="/evaluation-requests?tab=sent"
                                className={cn(LINK_CLASSES, "min-w-0")}
                                data-testid={`member-pending-request-${member.personId}`}
                              >
                                <Chip tier={1} wrap className="wrap-anywhere">
                                  {t("evaluationRequests:pending.chip", {
                                    name: pendingEvaluatorLabel(
                                      t,
                                      requestForm.members,
                                      pending.evaluatorPersonId,
                                    ),
                                    date: formatZonedShortDate(
                                      new Date(pending.createdAt),
                                      deviceTimeZone,
                                      i18n.language,
                                    ),
                                  })}
                                </Chip>
                              </Link>
                            ) : null}{" "}
                            {/* The undo payload rides the form: the name for
                              the toast. */}
                            <removeFetcher.Form
                              method="post"
                              className="inline-flex"
                              onSubmit={() => {
                                removeArmed.current = true;
                              }}
                            >
                              <input type="hidden" name="_action" value="remove-member" />
                              <input type="hidden" name="personId" value={member.personId} />
                              <input type="hidden" name="name" value={member.card.name} />
                              <Button
                                type="submit"
                                size="sm"
                                variant="danger"
                                data-testid={`member-remove-${member.personId}`}
                              >
                                {t("poolDetail.removeMember")}
                              </Button>
                            </removeFetcher.Form>
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>

          <aside ref={pageRailHeight} className="flex min-w-0 flex-col gap-5 min-[981px]:page-rail">
            <section className="space-y-3" data-testid="pool-facts">
              <h2 className={SECTION_HEADING_CLASSES}>{t("poolDetail.factsHeading")}</h2>
              <div className={CARD_CLASSES}>
                <p className="m-0 text-fg-faint text-sub" data-testid="pool-aggregates">
                  {t("pools.aggregates", {
                    members: String(pool.aggregates.members),
                    unevaluated: String(pool.aggregates.unevaluated),
                    evaluated: String(pool.aggregates.evaluated),
                  })}
                </p>
                {/* Only what does NOT happen — the honest boundary of this list. */}
                <p className="m-0 mt-3 text-fg-faint text-sub" data-testid="pool-privacy-note">
                  {t("poolDetail.privacyNote")}
                </p>
              </div>
            </section>
          </aside>
        </div>
        {/* The candidate panel over this list: rows = the shown
          member order (the render cap applied), job context = the pool's
          own job when it has one. */}
        <ListDetailPanel
          accept={["candidate"]}
          rows={{ candidate: members.map((member) => member.personId) }}
          {...(pool.jobId !== undefined && { candidateJobId: pool.jobId })}
        />
      </div>
    </main>
  );
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
