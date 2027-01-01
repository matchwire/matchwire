import { type EngagementTimeline, PRE_OFFER_CANDIDACY_STATES } from "@matchwire/schema";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { data, Link, useFetcher } from "react-router";
import { z } from "zod";
import { withdrawApplication } from "../applications.server";
import { loadAvailabilityForDetail } from "../availability.server";
import { applicationRefusalLabel } from "../components/candidacy-labels";
import {
  journeyStageLabels,
  nextActorLabels,
  nextWhatLabel,
  offerGuidance,
} from "../components/candidate-journey-labels";
import { JobContactLine } from "../components/job-contact-line";
import { JobFactsCard } from "../components/job-facts-card";
import { MaterialRoomSection } from "../components/material-room-section";
import { engagementEntryNote, engagementEntryText } from "../components/engagement-timeline-labels";
import { InterviewCancelConfirm } from "../components/interview-cancel-confirm";
import { Button } from "../components/ui/button";
import { Confirm } from "../components/ui/confirm";
import { Chip } from "../components/ui/chip";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { PageHeader } from "../components/ui/page-header";
import { StateChip } from "../components/ui/state-chip";
import { toast } from "../components/ui/toast";
import { counterpartHoldsContacts, loadEngagementTimeline } from "../engagements.server";
import { getInstance, getLocale } from "../i18n/i18next.server";
import { pageRailHeight } from "../lib/page-rail-height";
import { withOccupationNames } from "../occupation-names.server";
import { CANDIDATE_DECISIONS_HREF, CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import {
  isTransportFailed,
  sendFailedText,
  type TransportFailed,
  guardTransport,
} from "../lib/transport-failure";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { formatSlotLabel, formatZonedDateTime, formatZonedShortDate } from "../lib/zoned-time";
import { loadMaterialRoomView } from "../material-room.server";
import { requireCandidateSession } from "../session.server";
import type { Route } from "./+types/engagement-detail";

/**
 * Opens one active engagement with its timeline, next actor, and available actions.
 *
 * - The employer reviews decisions on the Decisions page.
 * - Candidacy withdrawal is terminal and not undoable. A candidacy-less
 *   engagement is a mutual pair, and mutual interest is a fixed fact the
 *   candidate cannot dissolve (D-059, ADR-0084): no withdrawal action is
 *   drawn there, and a forged `withdraw` / `undo-pass` post is a zero-write 400.
 * - Malformed, inaccessible, cross-organization, and absent IDs share one 404 response.
 */

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(context);
  // Reject malformed IDs before the database and return the same 404 as absence.
  if (!z.uuid().safeParse(params.jobId).success) {
    throw data(t("engagements:notFound"), { status: 404 });
  }
  const loaded = await loadEngagementTimeline({
    personId: session.personId,
    jobId: params.jobId,
  });
  if (loaded === null) {
    throw data(t("engagements:notFound"), { status: 404 });
  }
  // The job card's occupation chips read the viewer's-language names (D-119).
  const timeline = {
    ...loaded,
    job: await withOccupationNames(getLocale(context), loaded.job),
  };
  // Prefer the saved display zone and let the client fall back to its device zone.
  const [availability, materialRoom] = await Promise.all([
    loadAvailabilityForDetail(session.personId),
    // The pair's material view — null hides the section whole.
    loadMaterialRoomView(request, { jobId: params.jobId }),
  ]);
  // The grace is RUNNING only while its end is still ahead: `shareEndsAt`
  // survives the closure (the clock keeps reading "all ended"), so a bare
  // non-null would leave the screen promising a date that already passed —
  // the same gate /privacy's ② row and the room both carry.
  const graceRunning =
    timeline.ended && timeline.shareEndsAt !== null && timeline.shareEndsAt.getTime() > Date.now();
  // The clock has already closed the pair: every engagement ended and the
  // grace is spent. What is left is the record, never a share verb.
  const pairClosed =
    timeline.ended && timeline.shareEndsAt !== null && timeline.shareEndsAt.getTime() <= Date.now();
  // Contact permissions outlast the chat and apply across jobs at this company.
  const residualContacts = timeline.ended
    ? await counterpartHoldsContacts({ personId: session.personId, jobId: params.jobId })
    : false;
  const residualMaterials =
    graceRunning && (materialRoom?.states.some((state) => state.state === "granted") ?? false);
  return {
    metaTitle: t("engagements:metaTitle"),
    timeline,
    timeZone: availability.timeZone,
    materialRoom,
    residualMaterials,
    residualContacts,
    // Serve-time, like every other face of this clock.
    graceRunning,
    pairClosed,
  };
}

type EngagementActionData = { ok: true; undo: null; companyName: string } | { error: string };

export async function action({ request, params, context: routerContext }: Route.ActionArgs) {
  const { t } = getInstance(routerContext);
  const session = await requireCandidateSession(request);
  const form = await request.formData();
  const intent = form.get("_action");
  if (!z.uuid().safeParse(params.jobId).success) {
    return data({ error: t("engagements:notFound") }, { status: 404 });
  }
  // Re-resolve dispatch from server state instead of trusting form identifiers.
  const timeline = await loadEngagementTimeline({
    personId: session.personId,
    jobId: params.jobId,
  });
  if (timeline === null) {
    return data({ error: t("engagements:notFound") }, { status: 404 });
  }

  if (intent === "withdraw") {
    // The candidacy's withdrawal alone (terminal, no undo). A candidacy-less
    // engagement is a mutual pair (ADR-0142's arm rule), and mutual interest
    // is a fixed fact the candidate cannot dissolve (D-059, ADR-0084): the page draws no hand
    // there, and a forged post is a
    // zero-write 400 — the same posture as an unknown `_action`.
    if (timeline.ended || timeline.candidacyId === null) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await withdrawApplication({
      personId: session.personId,
      candidacyId: timeline.candidacyId,
    });
    if ("refused" in result) {
      return data({ error: applicationRefusalLabel(t, result.refused) }, { status: 400 });
    }
    return { ok: true as const, undo: null, companyName: timeline.companyName };
  }

  // Nothing this page writes can be undone: `undo-pass` lands here with every other unknown verb.
  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

/** Link actions use the same 44px hit target as buttons. */
const CANDO_ACTION_CLASSES = cn(
  "inline-flex min-h-11 w-full items-center justify-start rounded-input border border-border bg-surface px-4 py-2 text-fg text-meta no-underline hover:bg-ink-tint",
  FOCUS_RING,
);

/**
 * Page-owned withdrawal flow. Revalidation unmounts `WithdrawSection` once the
 * engagement ends, so the fetcher and toast must outlive that section. The
 * candidacy's withdrawal is terminal (ADR-0138's table): the completion toast
 * confirms the record and carries no undo.
 */
function useEngagementWithdraw(): () => void {
  const { t } = useTranslation("engagements");
  const fetcher = useFetcher<EngagementActionData | TransportFailed>();
  const armed = useRef(false);

  useEffect(() => {
    // Toast as soon as the action returns; waiting for idle loses the race to
    // revalidation and section unmount.
    if (fetcher.state === "submitting" || fetcher.data === undefined || !armed.current) return;
    armed.current = false;
    if (isTransportFailed(fetcher.data)) {
      // Cut off before the verdict: nothing was recorded, so the record's
      // toast would be a false promise — the hand says so in its own error
      // toast and stays on the page as the retry (D-248).
      toast({ title: sendFailedText(t, fetcher.data), variant: "error" });
      return;
    }
    if ("error" in fetcher.data) {
      toast({ title: fetcher.data.error, variant: "error" });
      return;
    }
    toast({ title: t("toast.recordNote") });
  }, [fetcher.state, fetcher.data, t]);

  return () => {
    armed.current = true;
    const form = new FormData();
    form.set("_action", "withdraw");
    fetcher.submit(form, { method: "post" });
  };
}

/**
 * Confirm withdrawal in two steps because it cannot be undone.
 * Drawn only while a candidacy stands: a candidacy-less engagement is a
 * mutual pair, and mutual interest is a fixed fact the candidate cannot
 * dissolve (D-059) — no hand is drawn rather than one that always
 * refuses (`docs/design/README.md` §13).
 */
function WithdrawSection({
  timeline,
  onWithdraw,
}: {
  timeline: EngagementTimeline;
  onWithdraw: () => void;
}) {
  const { t } = useTranslation("engagements");
  const [confirming, setConfirming] = useState(false);

  return (
    <Confirm
      variant="danger"
      armed={confirming}
      onArmedChange={setConfirming}
      trigger={
        <Button
          className="min-h-11 w-full justify-start"
          variant="danger"
          data-testid="engagement-withdraw-open"
        >
          {t("rail.withdraw")}
        </Button>
      }
      question={
        <span data-testid="engagement-withdraw-question">
          {t("rail.withdrawQuestionCandidacy", { companyName: timeline.companyName })}
        </span>
      }
    >
      <Button
        variant="danger"
        data-testid="engagement-withdraw-confirm"
        onClick={() => {
          setConfirming(false);
          onWithdraw();
        }}
      >
        {t("rail.withdrawConfirm")}
      </Button>
    </Confirm>
  );
}

/**
 * The person's cancel of the confirmed interview (D-139): the rail's
 * danger hand beside the confirmed schedule while the interview has not
 * started — the shared `InterviewCancelConfirm` (the history row draws the
 * same hand) with this room's words.
 */
function CancelInterviewSection({
  slotId,
  slotLabel,
  companyName,
}: {
  slotId: string;
  slotLabel: string;
  companyName: string;
}) {
  const { t } = useTranslation("engagements");
  return (
    <InterviewCancelConfirm
      slotId={slotId}
      triggerClassName="min-h-11 w-full justify-start"
      question={
        <span data-testid="engagement-cancel-interview-question">
          {t("rail.cancelInterviewQuestion", { slot: slotLabel, companyName })}
        </span>
      }
      labels={{
        trigger: t("rail.cancelInterview"),
        noteLabel: t("rail.availabilityNoteLabel"),
        notePlaceholder: t("rail.availabilityNotePlaceholder"),
        noteHelp: t("rail.availabilityNoteHelp"),
        confirm: t("rail.cancelInterviewConfirm"),
        dismiss: t("rail.cancelInterviewDismiss"),
      }}
      testIds={{
        open: "engagement-cancel-interview-open",
        note: "engagement-cancel-interview-note",
        confirm: "engagement-cancel-interview-confirm",
      }}
    />
  );
}

export default function EngagementDetailPage({ loaderData }: Route.ComponentProps) {
  const { t, i18n } = useTranslation("engagements");
  const { timeline } = loaderData;
  const onWithdraw = useEngagementWithdraw();
  const deviceTimeZone = useDeviceTimeZone();
  const effectiveTimeZone = loaderData.timeZone ?? deviceTimeZone;
  // Timeline and appliedAt timestamps share the slot labels'
  // effective zone — one screen, one zone.
  const dateTimeLabel = (value: string | Date) =>
    formatZonedDateTime(new Date(value), effectiveTimeZone, i18n.language);
  const stageLabels = journeyStageLabels(t);
  const actorLabels = nextActorLabels(t);
  const confirmedSlotLabel =
    timeline.confirmedSlot === null
      ? null
      : formatSlotLabel(
          new Date(timeline.confirmedSlot.startsAt),
          timeline.confirmedSlot.endsAt === null ? null : new Date(timeline.confirmedSlot.endsAt),
          effectiveTimeZone,
          i18n.language,
          t("profile:editor.period.rangeSeparator"),
        );
  // The employer's day-of contact: the posting's stated contact beside the
  // confirmed schedule (ADR-0216) — a value, never a request row.
  const dayOfContact = timeline.confirmedSlot?.employerContact ?? null;
  // The cancelled interview in the confirmed card's place (D-043, D-139):
  // the fact and where the next schedule comes from, until new slots arrive.
  const cancelledInterviewLabel =
    timeline.cancelledInterview === null
      ? null
      : formatSlotLabel(
          new Date(timeline.cancelledInterview.startsAt),
          timeline.cancelledInterview.endsAt === null
            ? null
            : new Date(timeline.cancelledInterview.endsAt),
          effectiveTimeZone,
          i18n.language,
          t("profile:editor.period.rangeSeparator"),
        );
  // The pair band's material: the confirmed slot once its start passed.
  const pairSlot =
    timeline.confirmedSlot !== null &&
    new Date(timeline.confirmedSlot.startsAt).getTime() <= Date.now()
      ? timeline.confirmedSlot
      : null;
  const offer = offerGuidance(t, timeline.candidacyState);
  const awaitingOwnResult =
    pairSlot !== null &&
    timeline.stage !== "meeting" &&
    pairSlot.candidateVerdict === null &&
    PRE_OFFER_CANDIDACY_STATES.some((state) => state === timeline.candidacyState);
  const handedOff =
    offer === null &&
    pairSlot !== null &&
    pairSlot.candidateVerdict === "continue" &&
    pairSlot.employerVerdict === "passed";

  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell space-y-5">
        <PageHeader
          breadcrumbs={[
            { label: t("breadcrumbHome"), href: CANDIDATE_HOME_HREF, testId: "back-to-home" },
            { label: timeline.companyName },
          ]}
          title={<span data-testid="engagement-company">{timeline.companyName}</span>}
        />
        {timeline.ended ? (
          <section
            className="rounded-card border border-border-soft bg-surface p-5 shadow-card"
            data-testid="engagement-ended-banner"
          >
            <p className="m-0 text-body text-fg">{t("ended.banner")}</p>
            {/* The sharing clock's concrete date: renders only
              while the WHOLE pair has ended — a partially ended pair says
              nothing here. Serve-time derivation in the person's zone. */}
            {loaderData.graceRunning && timeline.shareEndsAt !== null ? (
              <p className="m-0 mt-1.5 text-body text-fg" data-testid="engagement-share-ends">
                {t("ended.shareEnds", {
                  date: formatZonedShortDate(
                    new Date(timeline.shareEndsAt),
                    effectiveTimeZone,
                    i18n.language,
                  ),
                })}
              </p>
            ) : null}
            {loaderData.residualMaterials ? (
              <p
                className="m-0 mt-1.5 text-fg-faint text-sub"
                data-testid="engagement-residual-materials"
              >
                {t("ended.materialsRemain")}
              </p>
            ) : null}
            {loaderData.residualContacts ? (
              <p
                className="m-0 mt-1.5 text-fg-faint text-sub"
                data-testid="engagement-residual-contacts"
              >
                {t("ended.contactsRemain")}
              </p>
            ) : null}
            <p className="m-0 mt-1.5 text-fg-faint text-sub">{t("ended.note")}</p>
          </section>
        ) : null}
        <div
          className="grid grid-cols-1 items-start gap-5 min-[901px]:grid-cols-(--engagement-cols)"
          style={{ "--engagement-cols": "minmax(0,1fr) 360px" } as CSSProperties}
        >
          <section aria-label={t("timeline.heading")} className="space-y-4">
            <div className="flex flex-wrap items-baseline gap-2">
              {timeline.job !== null ? (
                <span
                  className="wrap-anywhere text-fg-muted text-meta"
                  data-testid="engagement-job-title"
                >
                  {timeline.job.title}
                </span>
              ) : null}
              {timeline.stage !== null ? (
                <StateChip tone="progress" data-testid="engagement-stage-chip">
                  {timeline.stage === "awaiting" && offer
                    ? offer.title
                    : stageLabels[timeline.stage]}
                </StateChip>
              ) : null}
              <Chip tier="quiet" data-testid="engagement-via-chip">
                {timeline.via === "conversation"
                  ? t("via.conversation")
                  : timeline.via === "apply"
                    ? t("via.apply")
                    : t("via.interest")}
              </Chip>
            </div>
            {/* The next-action box stays neutral because it is not a human decision. */}
            {!timeline.ended && timeline.stage !== null && timeline.nextActor !== null ? (
              <div
                className="border-fg-muted border-l-2 py-1.5 pl-3.5"
                data-testid="engagement-nextbox"
              >
                {offer === null ? (
                  <>
                    <p className="m-0 text-fg-faint text-sub">{t("nextBox.label")}</p>
                    <p
                      className="m-0 font-bold text-fg text-section"
                      data-testid="engagement-next-actor"
                    >
                      {actorLabels[timeline.nextActor]}
                    </p>
                  </>
                ) : timeline.stage === "meeting" ? (
                  <p className="m-0 font-semibold text-fg text-meta">{offer.title}</p>
                ) : null}
                <p
                  className="m-0 mt-0.5 text-fg-muted text-meta"
                  data-testid="engagement-next-what"
                >
                  {offer?.text ??
                    nextWhatLabel(t, {
                      via: timeline.via,
                      stage: timeline.stage,
                      nextActor: timeline.nextActor,
                      awaitingOwnResult: awaitingOwnResult,
                      cancelledInterview: timeline.cancelledInterview !== null,
                    })}
                </p>
                {/* Scheduling answers live in ONE place — /decisions (the room
                  stays display + guidance): link the door when the
                  waiting slot response is the person's own move. */}
                {timeline.stage === "scheduling" && timeline.nextActor === "you" ? (
                  <p className="m-0 mt-1 text-meta">
                    <Link
                      to={CANDIDATE_DECISIONS_HREF}
                      data-testid="engagement-slot-decide-link"
                      className={cn(
                        "coarse-hit-target inline-flex items-center text-wire-text underline",
                        FOCUS_RING,
                      )}
                    >
                      {t("nextBox.decideLink")}
                    </Link>
                  </p>
                ) : null}
              </div>
            ) : null}
            {/* The result-pair band: both sides' input state on the completed
              interview. Neutral chips + text (§5/§9 — information, not a decision);
              the negative never renders here (the terminal surfaces own it). */}
            {!timeline.ended && timeline.stage === "awaiting" && pairSlot !== null ? (
              <div
                className="rounded-card border border-border-soft bg-surface p-4 shadow-card"
                data-testid="engagement-result-pair"
              >
                <p className="m-0 mb-2 font-semibold text-fg text-meta">
                  {t("resultPair.heading")}
                </p>
                <dl className="m-0 flex flex-wrap gap-x-6 gap-y-2 text-body">
                  <div>
                    <dt className="text-fg-muted text-sub">{t("resultPair.you")}</dt>
                    <dd className="m-0 mt-0.5" data-testid="engagement-pair-own">
                      {pairSlot.candidateVerdict === "continue" &&
                      pairSlot.candidateVerdictAt !== null ? (
                        <Chip tier={2} wrap>
                          {t("resultPair.youContinue", {
                            date: dateTimeLabel(pairSlot.candidateVerdictAt),
                          })}
                        </Chip>
                      ) : (
                        <Chip tier="quiet" wrap>
                          {t("resultPair.pending")}
                        </Chip>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-fg-muted text-sub">{t("resultPair.them")}</dt>
                    <dd className="m-0 mt-0.5" data-testid="engagement-pair-them">
                      {pairSlot.employerVerdict === "passed" &&
                      pairSlot.employerVerdictAt !== null ? (
                        <Chip tier={2} wrap>
                          {t("resultPair.themPassed", {
                            date: dateTimeLabel(pairSlot.employerVerdictAt),
                          })}
                        </Chip>
                      ) : (
                        <Chip tier="quiet" wrap>
                          {t("resultPair.pending")}
                        </Chip>
                      )}
                    </dd>
                  </div>
                </dl>
                {awaitingOwnResult ? (
                  <p className="m-0 mt-2 text-fg-muted text-sub">
                    <Link
                      to={CANDIDATE_DECISIONS_HREF}
                      className={cn(STANDALONE_LINK_CLASSES, "text-sub")}
                      data-testid="engagement-pair-decide-link"
                    >
                      {t("resultPair.decideLink")}
                    </Link>
                  </p>
                ) : null}
                {handedOff ? (
                  <p
                    className="m-0 mt-3 border-border border-l-2 py-1 pl-3 text-fg-muted text-sub"
                    data-testid="engagement-handoff-note"
                  >
                    {t("resultPair.handoffNote")}
                  </p>
                ) : null}
              </div>
            ) : null}
            <ol className="flex list-none flex-col gap-4 p-0" data-testid="engagement-timeline">
              {timeline.entries.map((entry) => (
                <li
                  key={entry.id}
                  className="border-border-soft border-l pb-1 pl-4"
                  data-testid={`engagement-entry-${entry.source}`}
                >
                  <p className="m-0 flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <span className="text-fg-faint text-sub">
                      {dateTimeLabel(entry.occurredAt)}
                    </span>
                    <span className="font-semibold text-fg text-meta">
                      {actorLabels[entry.actor]}
                    </span>
                  </p>
                  <p className="m-0 mt-0.5 text-body text-fg">
                    {engagementEntryText(t, entry, effectiveTimeZone, i18n.language)}
                  </p>
                  {engagementEntryNote(t, entry) !== null ? (
                    <p
                      className="m-0 mt-0.5 text-fg-muted text-meta"
                      data-testid="engagement-entry-note"
                    >
                      {engagementEntryNote(t, entry)}
                    </p>
                  ) : null}
                </li>
              ))}
            </ol>

            {/* The pair's materials — hidden whole when empty. */}
            <MaterialRoomSection
              view={loaderData.materialRoom}
              subject={{
                companyName: timeline.companyName,
                jobTitle: timeline.job?.title ?? null,
              }}
              // The clock has closed this pair once the grace is spent: the record stays, the share verbs go — the same
              // face the room shows.
              roomClosed={loaderData.pairClosed}
            />
          </section>

          <aside
            ref={pageRailHeight}
            className="space-y-4 min-[901px]:page-rail"
            aria-label={t("rail.jobHeading")}
          >
            <section className="rounded-card border border-border-soft bg-surface p-5 shadow-card">
              <h2 className="m-0 mb-2 font-semibold text-fg text-meta">{t("rail.jobHeading")}</h2>
              <JobFactsCard job={timeline.job} companyName={timeline.companyName} />
              {/* Do not link gone or unpublished jobs to a surface that returns 404. */}
              {timeline.job?.published ? (
                <p className="m-0 mt-2">
                  <Link
                    to={`/search/${timeline.jobId}?from=eng&e=${timeline.jobId}`}
                    className={cn(STANDALONE_LINK_CLASSES, "text-meta")}
                    data-testid="engagement-view-posting"
                  >
                    {t("rail.viewPosting")}
                  </Link>
                </p>
              ) : null}
              {timeline.via === "apply" && timeline.appliedAt !== null ? (
                <div className="mt-4 border-border border-l-2 py-1 pl-3">
                  <p className="m-0 font-semibold text-fg text-sub">{t("rail.appliedHeading")}</p>
                  <p
                    className="m-0 mt-0.5 text-fg-muted text-sub"
                    data-testid="engagement-applied-at"
                  >
                    {t("rail.appliedAt", { date: dateTimeLabel(timeline.appliedAt) })}{" "}
                    {timeline.candidacyState !== null ? (
                      <StateChip state={timeline.candidacyState} />
                    ) : null}
                  </p>
                </div>
              ) : null}
            </section>
            <section className="rounded-card border border-border-soft bg-surface p-5 shadow-card">
              <h2 className="m-0 font-semibold text-fg text-meta">
                {timeline.ended ? t("ended.backHome") : t("rail.candoHeading")}
              </h2>
              <div className="mt-3 flex flex-col gap-2">
                {timeline.ended ? (
                  <>
                    {/* Keep the room available during the grace period and retain a closed record afterward. */}
                    {timeline.threadId !== null ? (
                      <Link
                        to={`/conversations/${timeline.threadId}`}
                        className={CANDO_ACTION_CLASSES}
                        data-testid="engagement-ended-room-link"
                      >
                        {t("ended.openRoom")}
                      </Link>
                    ) : null}
                    <Link
                      to={CANDIDATE_HOME_HREF}
                      className={CANDO_ACTION_CLASSES}
                      data-testid="engagement-back-home"
                    >
                      {t("ended.backHome")}
                    </Link>
                  </>
                ) : (
                  <>
                    {timeline.threadId !== null ? (
                      <Link
                        to={`/conversations/${timeline.threadId}`}
                        className={CANDO_ACTION_CLASSES}
                        data-testid="engagement-view-thread"
                      >
                        {t("rail.viewThread")}
                      </Link>
                    ) : null}
                    {confirmedSlotLabel !== null ? (
                      <p className="m-0 text-fg text-meta" data-testid="engagement-confirmed-slot">
                        {t("rail.confirmedSlot", { slot: confirmedSlotLabel })}
                      </p>
                    ) : null}
                    {cancelledInterviewLabel !== null && timeline.cancelledInterview !== null ? (
                      <p
                        className="m-0 text-fg text-meta"
                        data-testid="engagement-cancelled-interview"
                      >
                        {timeline.cancelledInterview.cancelledBy === "candidate"
                          ? t("rail.cancelledInterviewByYou", { slot: cancelledInterviewLabel })
                          : t("rail.cancelledInterviewByThem", { slot: cancelledInterviewLabel })}
                      </p>
                    ) : null}
                    {timeline.cancelledInterview?.cancelledBy === "candidate" &&
                    timeline.cancelledInterview.availabilityNote !== null ? (
                      // The words the candidate wrote, and whether they became
                      // registered availability at save time (D-139): the fact
                      // and the calendar door, never a second entry field.
                      <p
                        className="m-0 flex flex-col gap-1 text-fg-muted text-sub"
                        data-testid="engagement-availability-note"
                      >
                        <span>
                          {t("rail.availabilityNote", {
                            note: timeline.cancelledInterview.availabilityNote,
                          })}
                        </span>
                        <span data-testid="engagement-availability-registered">
                          {timeline.cancelledInterview.availabilityRegistered
                            ? t("rail.availabilityRegistered")
                            : t("rail.availabilityNotRegistered")}
                        </span>
                        <Link
                          to="/calendar"
                          className={STANDALONE_LINK_CLASSES}
                          data-testid="engagement-availability-calendar"
                        >
                          {timeline.cancelledInterview.availabilityRegistered
                            ? t("rail.reviewCalendar")
                            : t("rail.registerCalendar")}
                        </Link>
                      </p>
                    ) : null}
                    {confirmedSlotLabel !== null && dayOfContact !== null ? (
                      <p
                        className="m-0 text-fg-muted text-sub"
                        data-testid="engagement-day-of-contact"
                      >
                        {t("rail.dayOfContact")}
                        <JobContactLine
                          contact={dayOfContact}
                          testId="engagement-day-of-contact-line"
                        />
                      </p>
                    ) : null}
                    {timeline.confirmedSlot !== null ? (
                      // Resource-route download — document nav (<a>), never a client <Link>.
                      <a
                        href={`/interview-slots/${timeline.confirmedSlot.id}/calendar.ics`}
                        className={STANDALONE_LINK_CLASSES}
                        data-testid="engagement-slot-ics"
                      >
                        {t("rail.confirmedSlotIcs")}
                      </a>
                    ) : null}
                    {timeline.confirmedSlot !== null && confirmedSlotLabel !== null ? (
                      // The person's cancel (D-139): the hand until the
                      // interview starts, then the one sentence in its place.
                      pairSlot === null ? (
                        <CancelInterviewSection
                          slotId={timeline.confirmedSlot.id}
                          slotLabel={confirmedSlotLabel}
                          companyName={timeline.companyName}
                        />
                      ) : (
                        <p
                          className="m-0 text-fg-muted text-sub"
                          data-testid="engagement-interview-started"
                        >
                          {t("rail.interviewStarted")}
                        </p>
                      )
                    ) : null}
                    <Link
                      to="/profile#section-work"
                      className={CANDO_ACTION_CLASSES}
                      data-testid="engagement-add-profile"
                    >
                      {t("rail.addProfile")}
                    </Link>
                    {timeline.candidacyId !== null ? (
                      <WithdrawSection timeline={timeline} onWithdraw={onWithdraw} />
                    ) : null}
                  </>
                )}
              </div>
            </section>
          </aside>
        </div>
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
