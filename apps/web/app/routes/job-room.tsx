import { jobRoomJobRefusedPoint, jobRoomMatchesPausedPoint } from "@matchwire/edition";
import { isJobExcluded, isNewMatchingPaused } from "../matching-pause.server";
import {
  countOpenDecisionsForJob,
  getDb,
  listEmployerDecisionsForJob,
  marketSnapshotForJobs,
  type MatchExclusionCounts,
} from "@matchwire/db";
import {
  type CandidacyState,
  displayRequisitionState,
  type EmployerDecision,
  isClosedRequisitionState,
  jobPostingPublishReadiness,
} from "@matchwire/schema";
import { type CSSProperties, Fragment } from "react";
import { useTranslation } from "react-i18next";
import {
  data,
  Link,
  type ShouldRevalidateFunction,
  useFetcher,
  useSearchParams,
} from "react-router";
import {
  EmployerDecisionCard,
  MatchedHands,
  useEmployerDecideSend,
} from "../components/employer-decision-card";
import { MatchFitChips } from "../components/match-fit-chips";
import {
  LEAVING_CLASSES,
  STANDING_CLASSES,
  useVanishingEntries,
  useVisibleRefresh,
} from "../lib/vanishing";
import { formatZonedShortDate } from "../lib/zoned-time";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { declineReasonKindLabels } from "../components/decline-reason-labels";
import { ACTIVE_PIPELINE_STATES } from "../components/job-pipeline-section";
import { FragmentPoint } from "../components/fragment-point";
import { JobTabsHead } from "../components/job-tabs-head";
import { JobWeekNumbers, type JobWeekView } from "../components/job-week-numbers";
import { DecisionCalendarHost } from "../components/decision-calendar-panel";
import { DecisionChatHost } from "../components/decision-chat-panel";
import { JobReferenceListHost } from "../components/job-reference-panel";
import { ListDetailPanel } from "../components/list-detail-panel";
import {
  MATCH_EXCLUSION_REASON_ORDER,
  matchExclusionReasonLabels,
} from "../components/match-exclusion-labels";
import { panelOpenHref } from "../components/panel-params";
import { candidacyStateLabel } from "../components/candidacy-labels";
import { PairOriginChip } from "../components/pair-origin-chip";
import { publishItemLabels } from "../components/job-labels";
import { requisitionStateLabel } from "../components/pipeline-labels";
import { LIST_FRAME_PROPS, watchHandPressedOnPage } from "../components/ui/answer-leave-focus";
import { Banner } from "../components/ui/banner";
import { Card, CardTitle } from "../components/ui/card";
import { Chip } from "../components/ui/chip";
import { cn, STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "../components/ui/disclosure";
import { EmptyState } from "../components/ui/empty-state";
import { SECTION_HEADING_CLASSES } from "../components/ui/section-heading";
import { StateChip } from "../components/ui/state-chip";
import { Button } from "../components/ui/button";

import { loadStaffAdvanceVerdicts } from "../employer-decisions.server";
import { loadJobWeekNumbers } from "../employer-report.server";
import { getInstance } from "../i18n/i18next.server";
import { shouldRevalidateIgnoringSelection } from "../lib/selection-revalidate";
import { isSettingsOnlyChange } from "../lib/settings-revalidate";
import { formatNumber } from "../lib/intl-format";
import {
  countRoomMatchExclusions,
  isJobOwner,
  loadJobPosting,
  loadRoomMatched,
  loadRoomMatchReturnNotes,
  type RoomMatchedRow,
  type RoomMatchReturnNote,
  beginPostingOperation,
  setPostingPublished,
} from "../jobs.server";
import { loadStaffPersonIds } from "../candidates.server";
import { type EvaluationBadge, loadEvaluationBadges } from "../evaluations.server";
import { loadRoomKnownPeople, loadRoomPeopleSidecars, type RoomKnownRow } from "../intent.server";
import { loadOrgMembers, requireFullStaff } from "../org.server";
import { loadPipelineBoard } from "../pipeline.server";
import { useSendFailed } from "../lib/use-send-failed";
import { keepThroughTimedReread } from "../lib/timed-reread";
import type { Route } from "./+types/job-room";
import { missingJobRedirect } from "../jobs-notice.server";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { isTransportFailed, guardTransport } from "../lib/transport-failure";

/**
 * The job's Overview tab shows decisions, the match band, agent status and the
 * pipeline and market summaries. Closed, preparing, and full states are
 * mutually exclusive branches, so drafts have no code path to agent activity.
 * Decision writes reuse the `/org/decisions` action; the full pipeline lives on
 * the Pipeline tab, per-candidacy operations in the candidacy room, and the
 * job-level seat moves on the Settings tab.
 */

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * `?panel=` open/walk/close moves re-run no loader. This loader
 * records the match band's impressions (ADR-0072), so a selection-only
 * re-run would re-log the same serving; `?endedPage=` and every other
 * search change keeps the default — except a `?settings=`-only move (the
 * staff settings modal opening over this room), which is overlay
 * state and fuels no loader either.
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

export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const orgContext = { organizationId: session.organizationId };
  const record = await loadJobPosting(orgContext, session.personId, params.jobId);
  if (record === null) {
    // Missing and cross-organization are indistinguishable: back to the list,
    // which says once that the job was not found.
    throw missingJobRedirect();
  }
  const [board, decisionsForJob, decisionsCount, members] = await Promise.all([
    loadPipelineBoard(orgContext, session.personId, params.jobId),
    listEmployerDecisionsForJob(getDb(), orgContext, { jobId: params.jobId }),
    // The zone's count is the ledger aggregate, never the capped list length
    // (the list stops at its render cap; the count must not).
    countOpenDecisionsForJob(getDb(), orgContext, params.jobId),
    loadOrgMembers(orgContext),
  ]);
  const published = record.publishedAt !== null;
  // Use the shared display derivation so an unpublished job with a conversion
  // appears filled. Retain raw state only to decide whether republish is valid.
  const rawRequisitionState = board?.summary.requisitionState ?? "open";
  const requisitionState = displayRequisitionState({
    requisitionState: rawRequisitionState,
    published,
    hasConvertedHire: (board?.summary.counts.converted ?? 0) > 0,
  });
  const closed = isClosedRequisitionState(requisitionState);
  const fullRoom = !closed && published;
  // Market facts exist only for a published full room and reuse the report's
  // snapshot query, including the seven-day count and fail-closed publication gate.
  let market: { fit: number; new7d: number } | null = null;
  // The band shares the fullRoom gate: the zone renders only in
  // FullRoomBody, so reading (and recording exposure) for preparing/closed
  // rooms would log impressions nothing shows — logged ≡ shown (ADR-0072).
  let roomMatches: RoomMatchedRow[] = [];
  let matchingPaused = false;
  let jobRefused = false;
  // The engine's silent drops, said out loud as counts — null
  // while the match zone itself does not read (paused/preparing/closed
  // rooms); the footer renders beside both the list and the empty state.
  let matchExclusions: MatchExclusionCounts | null = null;
  let viewerIsOwner = false;
  let week: JobWeekView | null = null;
  if (fullRoom) {
    const weeks = await loadJobWeekNumbers(orgContext, session.personId, [params.jobId]);
    week = weeks.get(params.jobId) ?? null;
    const snapshot = await marketSnapshotForJobs(
      getDb(),
      orgContext,
      { side: "staff", personId: session.personId },
      [params.jobId],
    );
    const row = snapshot.jobs[0];
    market = row === undefined ? null : { fit: row.fit, new7d: row.new7d };
    matchingPaused = await isNewMatchingPaused(session.organizationId);
    // The job's arm of the one question (ADR-0133), asked only when the
    // organization accepts (a stopped organization's band is the
    // organization's, so the job is not asked): a refused job skips the
    // exclusion count, while every other job in the organization keeps
    // matching. The band holds no place of its own, so `heldPlaces` is 0.
    jobRefused =
      !matchingPaused && (await isJobExcluded(orgContext.organizationId, params.jobId, 0));
    // The band's rows: the match seam's company read, the
    // SAME set the home's section and the Decisions tab derive from. At zero
    // credit (ADR-0133, D-136 (2)) the band is the paused sentence alone, so
    // neither arm is read and nothing is exposed (logged ≡ shown); the
    // job-scope cap pause folds the engine's rows only. The exclusion counts
    // belong to the engine's serve and stay silent under either pause.
    if (!matchingPaused) {
      [roomMatches, viewerIsOwner] = await Promise.all([
        loadRoomMatched(orgContext, { jobId: params.jobId, viewerPersonId: session.personId }),
        isJobOwner(orgContext, { jobId: params.jobId, viewerPersonId: session.personId }),
      ]);
    }
    if (!matchingPaused && !jobRefused) {
      matchExclusions = await countRoomMatchExclusions(orgContext, {
        jobId: params.jobId,
        viewerPersonId: session.personId,
      });
    }
  }
  // The list's second arm (D-066): the people the
  // company proposed to through THIS job — awaiting a reply, or passed and eligible
  // again — that are not mutual (the Pipeline tab's band), hold no candidacy
  // (the board's rows are stage rows) and are not already matched rows. Read
  // for every full room except at zero credit, where the whole band folds
  // (D-136 (2)); these rows record no exposure (they are not engine results).
  let roomKnown: RoomKnownRow[] = [];
  if (fullRoom && !matchingPaused) {
    roomKnown = await loadRoomKnownPeople(orgContext, session.personId, params.jobId, {
      tokens: new Set(roomMatches.map((row) => row.personToken)),
      personIds: new Set((board?.entries ?? []).map((entry) => entry.personId)),
    });
  }
  // The sidecars every row carries (D-066): the pair's origin on this job
  // and the person's proposal ledger — the same facts the candidate room's
  // picker reads. The progress chip left this band: the ledger says the same
  // fact (this job's proposal awaits a reply) with the job's name and more (D-027).
  const roomPeople = await loadRoomPeopleSidecars(
    orgContext,
    { side: "staff", personId: session.personId },
    {
      jobId: params.jobId,
      people: [
        ...roomMatches.map((row) => ({ personToken: row.personToken, personId: row.personId })),
        ...roomKnown.map((row) => ({
          personToken: row.personToken,
          personId: row.person.personId,
        })),
      ],
    },
  );
  // The matched rows' origin is the seam's own reading (a card row wins over
  // the exposure log), so the band and the decision card spell one origin.
  for (const row of roomMatches) roomPeople.origins[row.personId] = row.origin;
  // The known rows in the order the pairs formed (origin instant ascending),
  // an offer-only pair (no origin) last; person id breaks ties so the order
  // is stable across reads (the VRT baseline depends on it).
  roomKnown.sort((a, b) => {
    const originA = roomPeople.origins[a.person.personId];
    const originB = roomPeople.origins[b.person.personId];
    const atA = originA === undefined ? Number.POSITIVE_INFINITY : originA.at.getTime();
    const atB = originB === undefined ? Number.POSITIVE_INFINITY : originB.at.getTime();
    return atA - atB || a.person.personId.localeCompare(b.person.personId);
  });
  // Badges for the engine's rows: the internal evaluation grade and the
  // staff marker — one bounded lookup each over the shown rows only.
  const matchPersonIds = roomMatches.map((row) => row.personId);
  const [matchEvaluations, matchStaffPersonIds, matchReturnNotes] =
    matchPersonIds.length > 0
      ? await Promise.all([
          loadEvaluationBadges(orgContext, matchPersonIds),
          loadStaffPersonIds(orgContext, matchPersonIds),
          // The re-entry annotations: prior reason + what changed,
          // a post-serve bounded read over the shown rows only.
          loadRoomMatchReturnNotes(orgContext, {
            jobId: params.jobId,
            personIds: matchPersonIds,
            viewerPersonId: session.personId,
          }),
        ])
      : [
          {} as Record<string, EvaluationBadge>,
          [] as string[],
          {} as Record<string, RoomMatchReturnNote>,
        ];
  // The room's advance cards carry the same verdict material as home and
  // /org/decisions — including out-of-turn cards (the room shows the
  // whole job's queue; disclosure is unchanged, the reader is the same org).
  const advanceVerdicts = await loadStaffAdvanceVerdicts(session, decisionsForJob.entries);
  const viewerMember = members.find((member) => member.personId === session.personId);
  return {
    metaTitle: t("jobs:room.metaTitle"),
    matchingPaused,
    jobRefused,
    title: record.posting.title,
    published,
    requisitionState,
    // The RAW seat state feeds the head chip's ledger-shared fold
    // (`jobHeadChipOf` derives display state itself); the room's own display
    // branches keep the derived state above.
    rawRequisitionState,
    hasConvertedHire: (board?.summary.counts.converted ?? 0) > 0,
    // Republish is available only when the display state is derived closed;
    // a raw filled/closed seat keeps its pipeline actions.
    canRepublish: closed && !isClosedRequisitionState(rawRequisitionState),
    decisions: decisionsForJob.entries,
    decisionsCount,
    advanceVerdicts,
    // The rail summarizes the active pipeline stages (v9.1) using counts from the
    // board aggregate. The Pipeline tab shows the full rows.
    pipelineSummary: ACTIVE_PIPELINE_STATES.map((state) => ({
      state,
      count: board?.summary.counts[state] ?? 0,
    })).filter((part) => part.count > 0),
    // Converted people named on the closed card.
    converted: (board?.entries ?? [])
      .filter((entry) => entry.state === "converted")
      .map((entry) => ({ candidacyId: entry.candidacyId, personName: entry.personName })),
    market,
    week,
    roomMatches,
    roomKnown,
    roomOrigins: roomPeople.origins,
    roomProposals: roomPeople.proposals,
    viewerIsOwner,
    matchExclusions,
    matchEvaluations,
    matchStaffPersonIds,
    matchReturnNotes,
    readiness: jobPostingPublishReadiness(record.posting),
    viewer: {
      personId: session.personId,
      name: viewerMember?.name ?? null,
      isAdmin: viewerMember?.role === "admin",
    },
  };
}

export async function action({ request, params, context }: Route.ActionArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const orgContext = { organizationId: session.organizationId };
  const form = await request.formData();
  // Republish is the sole exit from a derivation-only closed room. The publish
  // choke rechecks readiness and the server reads the current version because
  // this closed surface owns no editable client version.
  if (form.get("intent") === "republish") {
    const record = await loadJobPosting(orgContext, session.personId, params.jobId);
    if (record === null || record.publishedAt !== null) {
      // Missing, cross-organization, and already published jobs share a non-leaky 400.
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await setPostingPublished(orgContext, session.personId, {
      jobId: params.jobId,
      expectedVersion: record.version,
      published: true,
      operation: beginPostingOperation(request, session),
      actorPersonId: session.personId,
    });
    if (!("ok" in result)) {
      return data({ error: t("jobs:room.closed.republishError") }, { status: 409 });
    }
    return { ok: true as const };
  }
  // Job-level changes live on the Settings tab. This action's
  // only verb is republish.
  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

const LINK_CLASSES = cn(STANDALONE_LINK_CLASSES, "text-body");

type LoaderData = Route.ComponentProps["loaderData"];

/**
 * Names the resolved addressees without inventing a recipient — the card's
 * addressee chip. The wait is the card's own meta line, said
 * once.
 */
function turnNote(
  t: ReturnType<typeof useTranslation>["t"],
  decision: Pick<EmployerDecision, "addressees">,
): string {
  const names = decision.addressees
    .map((addressee) => t("jobs:room.decisions.person", { name: addressee.name }))
    .join(t("jobs:brief.listSeparator"));
  return t("jobs:room.decisions.turnOf", { names });
}

/**
 * The clock's re-read of this page, cut off before the server's answer,
 * leaves the page as it is (D-295): the answer is the data the router
 * already holds. Every other failed read is thrown on as it came.
 */
export async function clientLoader({ request, serverLoader }: Route.ClientLoaderArgs) {
  return keepThroughTimedReread(["routes/job-room"], request, serverLoader);
}

/** The room under the job reference any card's job ref-chip opens. */
export default function JobRoomPage(props: Route.ComponentProps) {
  return (
    <JobReferenceListHost>
      <DecisionCalendarHost>
        <DecisionChatHost>
          <JobRoomBody {...props} />
        </DecisionChatHost>
      </DecisionCalendarHost>
    </JobReferenceListHost>
  );
}

function JobRoomBody({ loaderData, params }: Route.ComponentProps) {
  const closed =
    loaderData.requisitionState === "filled" || loaderData.requisitionState === "closed";
  const fullRoom = !closed && loaderData.published;
  // The room's panel walk orders (D-235): candidates = every
  // person door this page draws, in display order — the decision cards'
  // subjects first (the zone sits above the band, and a subject in screening
  // is not a band row under D-066, so a band-only list opened the chip's
  // person as —/N), then the match band's rows; a one-item evaluate card
  // carries a subject but draws no chip (blind), so the rows may hold one
  // door-less value — same spelling as the home and /org/decisions lists;
  // decisions = the decision zone's rows. The panel itself sits at page level so a deep-linked
  // `?panel=` opens in every room state.
  const candidateRows = [
    ...new Set([
      ...loaderData.decisions.flatMap((entry) =>
        entry.subject.personId === null ? [] : [entry.subject.personId],
      ),
      ...loaderData.roomMatches.map((row) => row.personId),
      ...loaderData.roomKnown.map((row) => row.person.personId),
    ]),
  ];
  const decisionRows = loaderData.decisions.map((entry) => `${entry.kind}:${entry.ref}`);
  // A room hand cut off before the verdict: the pressed hand is the retry (D-248).
  const sendFailed = useSendFailed(undefined);
  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell space-y-6">
        <JobTabsHead
          jobId={params.jobId}
          title={loaderData.title}
          facts={{
            requisitionState: loaderData.rawRequisitionState,
            published: loaderData.published,
            hasConvertedHire: loaderData.hasConvertedHire,
          }}
          active="overview"
        />
        {sendFailed !== null ? <SendFailedBanner /> : null}
        {/* Only the full room has pipeline and market summaries. Draft and
          closed rooms keep the single column instead of an empty 360px lane. */}
        {fullRoom ? (
          <div
            className="grid grid-cols-1 items-start gap-6 min-[1001px]:grid-cols-(--room-cols)"
            style={{ "--room-cols": "minmax(0,1fr) 360px" } as CSSProperties}
          >
            <div className="flex min-w-0 flex-col gap-6">
              <FullRoomBody loaderData={loaderData} jobId={params.jobId} />
            </div>
            <RoomRail loaderData={loaderData} jobId={params.jobId} />
          </div>
        ) : (
          <div className="flex min-w-0 flex-col gap-6">
            {/* Exclusive early branches keep decision, pipeline, and agent zones
              structurally absent from draft and preparing rooms. */}
            {closed ? (
              <ClosedRoom loaderData={loaderData} />
            ) : (
              <PreparingRoom loaderData={loaderData} jobId={params.jobId} />
            )}
          </div>
        )}
      </div>
      <ListDetailPanel
        accept={["candidate", "decision"]}
        rows={{ candidate: candidateRows, decision: decisionRows }}
        candidateJobId={params.jobId}
        advanceVerdicts={loaderData.advanceVerdicts}
      />
    </main>
  );
}

/**
 * Closed history omits decision, pipeline, and agent zones. Republish appears
 * only when closure is display-derived while the raw seat remains open or held;
 * actual filled or closed seats remain pipeline-owned. The full ended history
 * lives on the Pipeline tab, one click away.
 */
function ClosedRoom({ loaderData }: { loaderData: LoaderData }) {
  const { t } = useTranslation("jobs");
  const fetcher = useFetcher<typeof action>();
  // Shown only while the fetcher rests, so each refusal enters as a new alert
  // and is spoken even when its words repeat the last one (D-451).
  const refusal =
    fetcher.state === "idle" && fetcher.data !== undefined && "error" in fetcher.data
      ? fetcher.data.error
      : null;
  const converted = loaderData.converted;
  return (
    <Card padding="md" data-testid="room-closed">
      <CardTitle>
        {t("room.closed.heading", {
          state: requisitionStateLabel(t, loaderData.requisitionState),
        })}
      </CardTitle>
      {converted.map((entry) => (
        <p key={entry.candidacyId} className="m-0 mt-3 flex items-center gap-2 text-body text-fg">
          {t("room.decisions.person", { name: entry.personName })}
          <StateChip state="converted" data-testid="room-converted-chip" />
        </p>
      ))}
      <p className="m-0 mt-3 text-fg-muted text-sub" data-testid="room-closed-note">
        {t("room.closed.agentNote", {
          state: requisitionStateLabel(t, loaderData.requisitionState),
        })}
      </p>
      {loaderData.canRepublish ? (
        // An accepted republish replaces this whole card with the open room:
        // the focus the hand dropped goes to the page's heading (§12).
        <fetcher.Form method="post" className="mt-4" onSubmit={watchHandPressedOnPage}>
          <input type="hidden" name="intent" value="republish" />
          <Button
            type="submit"
            size="sm"
            variant="solid"
            busy={fetcher.state !== "idle"}
            disabled={fetcher.state !== "idle"}
            data-testid="room-republish"
          >
            {t("room.closed.republish")}
          </Button>
          {refusal !== null ? (
            <Banner variant="error" className="mt-2" data-testid="room-republish-error">
              {refusal}
            </Banner>
          ) : null}
        </fetcher.Form>
      ) : null}
    </Card>
  );
}

/**
 * Preparing rooms are unpublished drafts (publication is the
 * delegation, so a published job is never "preparing") and expose no agent
 * activity. The Pipeline tab shows existing candidacies, while decisions and
 * agent work stay exclusive to the full room.
 */
function PreparingRoom({ loaderData, jobId }: { loaderData: LoaderData; jobId: string }) {
  const { t } = useTranslation("jobs");
  const itemLabels = publishItemLabels(t);
  const unmet = loaderData.readiness.items
    .filter((item) => !item.met)
    .map((item) => itemLabels[item.id]);
  return (
    <Card padding="md" data-testid="room-preparing">
      <CardTitle>{t("room.preparing.heading")}</CardTitle>
      <p className="m-0 mt-3 text-body text-fg" data-testid="room-draft-note">
        {t("room.preparing.draftNote")}
      </p>
      {unmet.length > 0 ? (
        <p className="m-0 mt-2 text-fg-muted text-sub" data-testid="room-draft-check">
          {t("room.preparing.checkRemaining", {
            n: String(unmet.length),
            items: unmet.join(t("common:separator.enumeration")),
          })}
        </p>
      ) : null}
      <div className="mt-4">
        <Link to={`/jobs/${jobId}/brief`} className={LINK_CLASSES} data-testid="room-continue">
          {t("room.preparing.continue")}
        </Link>
      </div>
    </Card>
  );
}

/** Published and delegated room with decisions, the match band, and agent work. */
function FullRoomBody({ loaderData, jobId }: { loaderData: LoaderData; jobId: string }) {
  const { t } = useTranslation("jobs");
  const [searchParams] = useSearchParams();
  const decisions = loaderData.decisions;
  const viewerId = loaderData.viewer.personId;
  return (
    <>
      <section
        aria-labelledby="room-decisions-heading"
        className="outline-none"
        data-testid="room-decisions"
        {...LIST_FRAME_PROPS}
      >
        <h2 id="room-decisions-heading" className={SECTION_HEADING_CLASSES}>
          {t("room.decisions.heading")}
          {loaderData.decisionsCount > 0 ? (
            <span className="ml-2 text-fg-muted text-meta" data-testid="room-decisions-count">
              {t("room.decisions.count", { n: String(loaderData.decisionsCount) })}
            </span>
          ) : null}
        </h2>
        {decisions.length === 0 ? (
          <EmptyState
            title={t("room.decisions.empty")}
            description={t("room.decisions.emptyNote")}
            // empty-action-none: No decisions left. The match and pipeline sections already offer actions.
            action={null}
            data-testid="room-decisions-empty"
          />
        ) : (
          <div className="flex flex-col gap-3">
            {decisions.map((decision) => {
              const myTurn = decision.addressees.some(
                (addressee) => addressee.personId === viewerId,
              );
              return (
                <EmployerDecisionCard
                  key={`${decision.kind}-${decision.ref}`}
                  decision={decision}
                  advanceVerdict={loaderData.advanceVerdicts[decision.ref]}
                  showKindChip
                  // Other people's turns remain visible but are not actionable.
                  disabled={!myTurn}
                  addresseeNote={turnNote(t, decision)}
                  // Open the candidate over the current room and leave a distinct link to
                  // the decision.
                  {...(decision.subject.personId !== null && {
                    personPanelHref: panelOpenHref(
                      `/jobs/${jobId}`,
                      searchParams,
                      decision.subject.personId,
                    ),
                  })}
                />
              );
            })}
          </div>
        )}
      </section>

      <RoomPeopleBand loaderData={loaderData} jobId={jobId} />

      <section data-testid="room-agent">
        <h2 className={SECTION_HEADING_CLASSES}>{t("room.agent.heading")}</h2>
        <Card>
          {loaderData.week === null ? null : (
            <div className="mb-3">
              <JobWeekNumbers jobId={jobId} week={loaderData.week} />
              <p className="m-0 mt-2 text-fg-faint text-sub">{t("list.weekNote")}</p>
            </div>
          )}
          <p className="m-0 flex flex-wrap gap-4">
            <Link to="/messages" className={LINK_CLASSES} data-testid="room-agent-inbox">
              {t("room.agent.inbox")}
            </Link>
          </p>
        </Card>
      </section>
    </>
  );
}

/**
 * People for this job (ADR-0134: the per-job list is
 * the first of the three employer-facing candidate lists, and it tells a
 * candidate who expressed interest from search apart from an engine match. Product
 * canon §3 3.). Two arms in one list (D-066): the engine's served rows first
 * (ranked by match strength, exposure recorded — ADR-0072), then the people
 * the company knows through this job — their own interested from search, or
 * the company's own proposal — which record nothing. Every row carries the
 * pair's origin chip and the proposal ledger, in the candidate room's
 * picker's words; the progress chip left this band because the ledger says
 * the same fact with more (D-027). The heading always renders: zero rows on
 * both arms show the EmptyState (never a vanished section); the job-scope
 * cap pause replaces the ENGINE's rows with its notice while the known
 * people stay listed under it, and the organization's zero-credit pause
 * folds BOTH arms behind the paused sentence — no row, no count, no note
 * (ADR-0133, D-136 (2)).
 * Each row is a door to the candidate's room WITH this job's `?job=`
 * comparison context, and nothing else: the interested verb is made in the
 * room, where the judgment material is (ADR-0135).
 */
/** The band row's key — the pair on this job is the person. */
const roomMatchKey = (row: RoomMatchedRow) => row.personId;

function RoomPeopleBand({ loaderData, jobId }: { loaderData: LoaderData; jobId: string }) {
  const { t } = useTranslation("jobs");
  const [searchParams] = useSearchParams();
  // At zero credit the band is the paused sentence alone (D-136 (2)): both
  // arms fold, whatever the loader carried.
  const folded = loaderData.matchingPaused;
  const matches = folded ? [] : loaderData.roomMatches;
  const known = folded ? [] : loaderData.roomKnown;
  // The band re-reads every 15 seconds while visible, and a
  // row the read dropped — the candidate passed, or answered elsewhere —
  // fades out before it leaves the list; a row whose interest arrived keeps
  // its key and re-renders with the chip.
  useVisibleRefresh(matches.length > 0);
  // The row's key is the pair (this job, the person): the candidate's
  // interest moves the standing row from the card to the interest row, and
  // the row gains the chip in place. A pass or a proposal leaves the row to
  // the re-read: the action's revalidation drops it and it fades (an undo
  // brings it back the same way — no local hiding to forget).
  const shownMatches = useVanishingEntries(matches, roomMatchKey);
  const total = matches.length + known.length;
  const doorOf = (personId: string) => panelOpenHref(`/jobs/${jobId}`, searchParams, personId);
  const paused = loaderData.matchingPaused || loaderData.jobRefused;
  return (
    <section
      aria-labelledby="room-matches-heading"
      className="outline-none"
      data-testid="room-matches"
      {...LIST_FRAME_PROPS}
    >
      <h2 id="room-matches-heading" className={SECTION_HEADING_CLASSES}>
        {t("room.people.heading")}
        {total > 0 ? (
          <span className="ml-2 text-fg-muted text-meta" data-testid="room-people-count">
            {t("room.people.count", { n: String(total) })}
          </span>
        ) : null}
      </h2>
      {/* The zero-credit pause is the whole band; the job's own "no" keeps
          the known rows and leaves the ENGINE's silence to the module's
          words at its point — the core holds no reason. */}
      {loaderData.matchingPaused ? (
        <FragmentPoint point={jobRoomMatchesPausedPoint} testId="room-matches-paused" />
      ) : loaderData.jobRefused ? (
        <FragmentPoint point={jobRoomJobRefusedPoint} testId="room-matches-job-refused" />
      ) : total === 0 ? (
        <>
          <EmptyState
            title={t("room.matches.empty")}
            // empty-action-none: The engine supplies matches. Wait for the next one.
            action={null}
            data-testid="room-matches-empty"
          />
          {/* The empty rail is exactly where the withheld counts matter most
              (Goal 3): An empty list message plus a silent hold-back would be the
              dishonest face. */}
          <RoomMatchExclusionsFooter exclusions={loaderData.matchExclusions} />
        </>
      ) : null}
      {total > 0 ? (
        <Card className={cn(paused ? "mt-2" : null)}>
          <ul className="m-0 list-none p-0" data-testid="room-matches-list">
            {shownMatches.map(({ entry: row, leaving }) => (
              <li
                key={row.personId}
                className={cn(
                  "border-border-soft border-b py-2.5 first:pt-0 last:border-b-0 last:pb-0",
                  leaving ? LEAVING_CLASSES : STANDING_CLASSES,
                )}
                data-leaving={leaving ? "true" : undefined}
                data-testid={`room-match-${row.personId}`}
              >
                <span className="flex flex-wrap items-center gap-2">
                  <Link
                    to={doorOf(row.personId)}
                    preventScrollReset
                    className={cn(LINK_CLASSES, "font-medium")}
                    data-testid={`room-match-door-${row.personId}`}
                  >
                    {row.kind === "identified"
                      ? row.name
                      : t("room.matches.anonymousName", { handle: row.handle })}
                  </Link>{" "}
                  <MatchStaffBadge personId={row.personId} loaderData={loaderData} />{" "}
                  <MatchEvaluationBadge personId={row.personId} loaderData={loaderData} />{" "}
                  <RoomOriginChip personId={row.personId} loaderData={loaderData} />
                  <RoomInterestChip row={row} />
                </span>
                {/* The four fit chips — the same renderer the matched card and
                    the candidate's card wear. */}
                <MatchFitChips fit={row.fit} testId={`room-match-${row.personId}`} />
                {row.note !== null ? (
                  <span
                    className="mt-1 block text-fg-muted text-meta"
                    data-testid={`room-match-${row.personId}-note`}
                  >
                    {t("candidates:room.propose.noteFromCandidate", { note: row.note })}
                  </span>
                ) : null}
                <MatchReturnNote note={loaderData.matchReturnNotes[row.personId]} />
                <RoomProposalLedger personId={row.personId} loaderData={loaderData} />
                {loaderData.viewerIsOwner ? (
                  <RoomMatchedHands row={row} jobId={jobId} leaving={leaving} />
                ) : null}
              </li>
            ))}
            {known.map((row) => (
              <li
                key={row.person.personId}
                className="border-border-soft border-b py-2.5 first:pt-0 last:border-b-0 last:pb-0"
                data-testid={`room-match-${row.person.personId}`}
              >
                {/* A proposed row carries no engine reading: the origin chip
                    says how the pair formed and the ledger where the
                    proposal stands. */}
                <span className="flex flex-wrap items-center gap-2">
                  <Link
                    to={doorOf(row.person.personId)}
                    preventScrollReset
                    className={cn(LINK_CLASSES, "font-medium")}
                    data-testid={`room-match-door-${row.person.personId}`}
                  >
                    {row.person.kind === "identified"
                      ? row.person.name
                      : t("room.matches.anonymousName", { handle: row.person.handle })}
                  </Link>{" "}
                  <RoomOriginChip personId={row.person.personId} loaderData={loaderData} />
                </span>
                <RoomProposalLedger personId={row.person.personId} loaderData={loaderData} />
              </li>
            ))}
          </ul>
          {/* One honest line about the ORDER of the matched rows — the job's
              stored ranking, then the interest's arrival; a list of proposed
              people alone has no ranking to explain. */}
          {matches.length > 0 ? (
            <p className="m-0 mt-2 text-fg-faint text-sub" data-testid="room-matches-note">
              {t("room.matches.note")}
            </p>
          ) : null}
          <RoomMatchExclusionsFooter exclusions={loaderData.matchExclusions} />
        </Card>
      ) : null}
    </section>
  );
}

/** Show when the candidate expressed interest after the engine matched the pair (R6). */
function RoomInterestChip({ row }: { row: RoomMatchedRow }) {
  const { t, i18n } = useTranslation("staffDecisions");
  const timeZone = useDeviceTimeZone();
  if (row.interestArrivedAt === null) return null;
  return (
    <StateChip tone="progress" marker={false} data-testid={`room-match-${row.personId}-interest`}>
      {t("card.interestArrived", {
        date: formatZonedShortDate(row.interestArrivedAt, timeZone, i18n.language),
      })}
    </StateChip>
  );
}

/**
 * The owner's hands on a band row: the SAME two hands the matched
 * decision card carries, posting through the same doors. The row holds no
 * optimistic hide of its own — the pass's revalidation drops it from the
 * read and the band's fade (`useVanishingEntries`) carries it off screen.
 * Because the row stands through the send, the send's window closes both
 * hands from the press until the fetcher is idle with this answer, and the
 * fade keeps them closed while the row leaves — a `leaving` row is
 * `pointer-events-none` but still reachable from the keyboard.
 */
function RoomMatchedHands({
  row,
  jobId,
  leaving,
}: {
  row: RoomMatchedRow;
  jobId: string;
  leaving: boolean;
}) {
  const { t } = useTranslation("jobs");
  const { decide, sending } = useEmployerDecideSend({});
  return (
    <MatchedHands
      matchedRef={row.ref}
      personId={row.personId}
      jobId={jobId}
      candidateName={
        row.kind === "identified"
          ? row.name
          : t("room.matches.anonymousName", { handle: row.handle })
      }
      decide={decide}
      sending={sending}
      disabled={leaving}
      testIdSuffix={`-${row.personId}`}
    />
  );
}

/** The pair's origin chip on a list row — only for a formed pair (an offer-only pair has none). */
function RoomOriginChip({ personId, loaderData }: { personId: string; loaderData: LoaderData }) {
  const origin = loaderData.roomOrigins[personId];
  if (origin === undefined) return null;
  return <PairOriginChip origin={origin} data-testid={`room-people-origin-${personId}`} />;
}

/**
 * The proposal ledger under a list row (product canon §3 4.: the company's
 * current status per proposal — D-066, in the candidate room's picker's
 * words): one item per standing proposal — a job, or the terms row
 * (for terms independent of a job) — in arrival order. Pending and mutual states
 * use chips. Plain text reports a pass and invites a retry only for jobs (D-058: a
 * pass is the company's status, never a person's recorded decision, so it
 * is neither a chip nor amber). Show the absence of a proposal in the faint
 * grade. The ledger carries no dates and no chat door: the row's door opens
 * the candidate's room, where the full picker lives.
 */
function RoomProposalLedger({
  personId,
  loaderData,
}: {
  personId: string;
  loaderData: LoaderData;
}) {
  const { t } = useTranslation("jobs");
  const entries = loaderData.roomProposals[personId] ?? [];
  return (
    <span
      className="mt-1 flex flex-wrap items-center gap-1.5"
      data-testid={`room-people-proposals-${personId}`}
    >
      {entries.length === 0 ? (
        <span className="text-fg-faint text-meta">{t("room.people.noProposal")}</span>
      ) : (
        entries.map((entry) => {
          const key = entry.kind === "terms" ? "terms" : entry.jobId;
          const title = entry.kind === "terms" ? t("room.people.termsTitle") : entry.title;
          const testId = `room-people-proposal-${personId}-${key}`;
          if (entry.current.state === "passed") {
            return (
              <span key={key} className="text-fg-muted text-meta" data-testid={testId}>
                {t(entry.kind === "terms" ? "room.people.passedTerms" : "room.people.passed", {
                  title,
                })}
              </span>
            );
          }
          return (
            <StateChip
              key={key}
              tone={entry.current.state === "mutual" ? "active" : "progress"}
              marker={false}
              data-testid={testId}
            >
              {entry.current.state === "mutual"
                ? t("room.people.mutual", { title })
                : t("room.people.waiting", { title })}
            </StateChip>
          );
        })
      )}
    </span>
  );
}

/**
 * The re-entry annotation (ADR-0137): a previously declined pair
 * never re-enters silently — one line says the prior reason and what
 * changed, in the row's own quiet grade (no color, no link, never a history
 * inventory). A timing return is worded as a positive reunion proposal, not
 * a retry.
 */
function MatchReturnNote({ note }: { note: RoomMatchReturnNote | undefined }) {
  const { t } = useTranslation("jobs");
  if (note === undefined) return null;
  // Static t() per closed cause — the catalog extractor sees every key, and
  // the Record compile-forces a phrase for any future cause.
  const changeLabels: Record<Exclude<RoomMatchReturnNote["cause"], "resume_at_arrived">, string> = {
    profile_changed: t("room.returnNote.changes.profile_changed"),
    job_changed: t("room.returnNote.changes.job_changed"),
    released: t("room.returnNote.changes.released"),
  };
  return (
    <span className="mt-1 block text-fg-faint text-sub" data-testid="room-match-return-note">
      {note.cause === "resume_at_arrived"
        ? t("room.returnNote.timing")
        : t("room.returnNote.line", {
            reason: declineReasonKindLabels(t)[note.kind],
            change: changeLabels[note.cause],
          })}
    </span>
  );
}

/**
 * Explain exclusions: the engine's load gates drop silently — this
 * footer says how many, per closed reason, in the §6 neutral style
 * (`fg-faint` counts, no semantic color, no amber, no names — the counts
 * choke cannot even return a person). Zero exclusions = no footer: an empty
 * disclosure would be noise, not honesty.
 */
function RoomMatchExclusionsFooter({ exclusions }: { exclusions: MatchExclusionCounts | null }) {
  const { t } = useTranslation("jobs");
  if (exclusions === null) return null;
  // The reasons are a partition (each person once — the choke's precedence
  // rule), so the heading's sum IS a distinct-person total. Iterating the
  // closed enum keeps a future gate from silently missing the footer.
  const total = MATCH_EXCLUSION_REASON_ORDER.reduce((sum, reason) => sum + exclusions[reason], 0);
  if (total === 0) return null;
  const labels = matchExclusionReasonLabels(t);
  const reasons = MATCH_EXCLUSION_REASON_ORDER.filter((reason) => exclusions[reason] > 0);
  return (
    <Disclosure className="mt-2" data-testid="room-matches-exclusions">
      <DisclosureTrigger
        className="rounded-input text-fg-faint text-sub"
        data-testid="room-matches-exclusions-toggle"
      >
        {t("room.exclusions.heading", { total: String(total) })}
      </DisclosureTrigger>
      <DisclosureContent>
        <ul
          className="m-0 mt-1 list-none space-y-0.5 p-0"
          data-testid="room-matches-exclusions-list"
        >
          {reasons.map((reason) => (
            <li key={reason} className="text-fg-faint text-sub">
              {t("room.exclusions.reasonCount", {
                reason: labels[reason],
                total: String(exclusions[reason]),
              })}
            </li>
          ))}
        </ul>
      </DisclosureContent>
    </Disclosure>
  );
}

/**
 * Staff badge distinguishes an open-to-work organization member from an
 * outside candidate. Neutral treatment presents membership as a fact, not a
 * signal (the shared card vocabulary — `candidates` catalog).
 */
function MatchStaffBadge({ personId, loaderData }: { personId: string; loaderData: LoaderData }) {
  const { t } = useTranslation("candidates");
  if (!loaderData.matchStaffPersonIds.includes(personId)) return null;
  return (
    <Chip tier={2} data-testid={`staff-badge-${personId}`}>
      {t("card.staffBadge")}
    </Chip>
  );
}

/** The organization's internal evaluation grade, when one exists — working state, organization-private. */
function MatchEvaluationBadge({
  personId,
  loaderData,
}: {
  personId: string;
  loaderData: LoaderData;
}) {
  const { t } = useTranslation("candidates");
  const badge = loaderData.matchEvaluations[personId];
  if (badge === undefined || badge.grade === null) return null;
  return (
    <Chip tier={2} data-testid={`eval-grade-${personId}`}>
      {t("card.evaluationGrade", { grade: badge.grade })}
    </Chip>
  );
}

/**
 * The full room's rail shows counts by pipeline stage
 * with a link to the full Pipeline tab so staff can check progress
 * at a glance (v9.1), plus market conditions. The tabs already link
 * to the other sections, so the rail does not repeat those links.
 */
function RoomRail({ loaderData, jobId }: { loaderData: LoaderData; jobId: string }) {
  const { t, i18n } = useTranslation("jobs");
  const locale = i18n.language;
  return (
    <div className="flex flex-col gap-4 lg:col-span-1">
      <Card data-testid="rail-pipeline-summary">
        <CardTitle className="text-meta">{t("room.pipeline.heading")}</CardTitle>
        {loaderData.pipelineSummary.length === 0 ? (
          <p className="m-0 mt-2 text-fg-muted text-sub" data-testid="rail-pipeline-empty">
            {t("room.pipeline.empty")}
          </p>
        ) : (
          <dl
            className="m-0 mt-3 grid grid-cols-3 gap-x-3 gap-y-1 text-sub"
            data-testid="rail-pipeline-counts"
          >
            {loaderData.pipelineSummary.map((part) => (
              <Fragment key={part.state}>
                <dt className="col-span-2 text-fg-muted">
                  {candidacyStateLabel(t, part.state as CandidacyState)}
                </dt>
                <dd className="col-span-1 m-0 text-fg tabular-nums">
                  {t("room.pipelineSummary.count", { n: String(part.count) })}
                </dd>
              </Fragment>
            ))}
          </dl>
        )}
        <p className="m-0 mt-2">
          <Link
            to={`/jobs/${jobId}/pipeline`}
            className={cn(LINK_CLASSES, "text-meta")}
            data-testid="rail-pipeline-door"
          >
            {t("room.pipelineSummary.door")}
          </Link>
        </p>
      </Card>

      {loaderData.market !== null ? (
        <Card data-testid="rail-market">
          <CardTitle className="text-meta">{t("room.rail.market.heading")}</CardTitle>
          <p className="m-0 mt-2 text-body text-fg" data-testid="rail-market-count">
            {t("room.rail.market.line", { n: formatNumber(loaderData.market.fit, locale) })}{" "}
            {/* Seven-day arrivals share the report snapshot and remain visible at zero. */}
            <span className="text-fg-muted text-sub" data-testid="rail-market-new7d">
              {t("room.rail.market.new7d", {
                n: formatNumber(loaderData.market.new7d, locale),
              })}
            </span>
          </p>
          <p className="m-0 mt-2">
            <Link
              to={`/report?job=${jobId}`}
              className={cn(LINK_CLASSES, "text-meta")}
              data-testid="rail-market-report"
            >
              {t("room.rail.market.report")}
            </Link>
          </p>
        </Card>
      ) : null}
    </div>
  );
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
