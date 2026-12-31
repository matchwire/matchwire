import type {
  AgreementAnswer,
  AvailabilitySlotOutput,
  CandidateAgreementDecision,
  CandidateContinueDecision,
  CandidateDecision,
  CandidateFactDecision,
  CandidateFrameDecision,
  CandidateProposalDecision,
  JobFacts,
} from "@matchwire/schema";
import {
  DEFAULT_INTERVIEW_LEAD_TIME,
  type InterviewLeadTime,
  interviewSlotWithinAvailability,
  leadTimeBoundary,
} from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { Form, Link } from "react-router";
import type { FrameConsultationJobRow } from "@matchwire/db";
import { useDeviceTimeZone } from "../../lib/use-device-time-zone";
import {
  buildComparisonRows,
  type ComparisonPrefs,
  type ComparisonRow,
} from "../../lib/comparison-rows";
import { formatSlotLabel } from "../../lib/zoned-time";
import { comparisonItemLabels, comparisonVerdictLabels } from "../candidate-journey-labels";
import type { SuggestionSourceNames } from "../candidate-suggestions";
import { JobFactsCard } from "../job-facts-card";
import { MatchScoreBandChip } from "../match-score-band-chip";
import { MatchList, type MatchListRow } from "../match-list";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "../ui/cn";
import type { DecisionFoldView } from "./decision-fold";

/**
 * The candidate decision detail's context parts (the staff-context
 * symmetry), extracted verbatim from `routes/decision-detail.tsx` so the
 * list-over-panel can render the SAME evidence next to the same card.
 * Display-only: every fact arrives from the standalone route's loader (the
 * single origin the panel reads through its fetcher); no fold, no predicate
 * is called here.
 */

const KICKER_CLASSES = "m-0 mb-2 text-fg-faint text-sub";
const LINK_CLASSES = cn("inline-link rounded-input", FOCUS_RING);

export type CandidateDetailView =
  | {
      kind: "slot";
      decision: CandidateDecision & { kind: "slot" };
      jobTitle: string | null;
      job: JobFacts | null;
      /** CandidacyDetail supplies the job id because slot decisions do not; null on an agreement seat. */
      jobId: string | null;
      availabilitySlots: AvailabilitySlotOutput[];
      timeZone: string | null;
      /** Minimum notice for interviews. Null uses the product default. */
      leadTime: InterviewLeadTime | null;
    }
  | {
      kind: "continue";
      decision: CandidateContinueDecision;
      job: JobFacts | null;
      prefs: ComparisonPrefs;
    }
  | {
      kind: "frame";
      decision: CandidateFrameDecision;
      /** The jobs exactly this axis keeps out, ranking order (the seat's evidence). */
      jobs: FrameConsultationJobRow[];
    }
  /**
   * One profile fact a posting asked for: the card IS the seat —
   * the request's title, source line, reason and its three hands ride the
   * same `DecisionCard` the queue shows; the seat adds the answer material.
   */
  | {
      kind: "fact";
      decision: CandidateFactDecision;
      sourceNames: SuggestionSourceNames;
      hasWorkEntry: boolean;
      /** An unresolved imported summary draft stands. */
      hasSummaryDraft: boolean;
    }
  /**
   * One company's proposal: the card itself IS the evidence (the
   * terms row and the person's answer). `open` false = answered — the seat
   * shows the answered fold, no verbs.
   */
  | {
      kind: "proposal";
      decision: CandidateProposalDecision;
      open: boolean;
      /**
       * The terms row's disclosure line: the loader's
       * `mutualOpensName` verdict for this company — the card names the
       * disclosure under its hands while true and the row is open.
       */
      mutualOpensName: boolean;
    }
  /**
   * One agreement record (ADR-0229): the card is the evidence (the
   * company recorded the fact; the terms live in the chat). `answer` non-null
   * = answered — the seat shows the answered fold, no verbs.
   */
  | {
      kind: "agreement";
      decision: CandidateAgreementDecision;
      answer: AgreementAnswer | null;
      answeredAt: Date | null;
    }
  /** A settled ref whose subject is still readable — the R4 fold, no actions. */
  | { kind: "fold"; fold: DecisionFoldView };

/** The variants that carry a decision — every context part below reads these only. */
type CandidateDecisionView = Exclude<CandidateDetailView, { kind: "fold" }>;

/**
 * The variants that carry a JOB axis — the job and proof sections read these.
 * The frame seat carries a job LIST rather than one job, so it is
 * structurally outside both sections.
 */
export type CandidateJobDecisionView = Exclude<
  CandidateDecisionView,
  { kind: "frame" } | { kind: "proposal" } | { kind: "agreement" } | { kind: "fact" }
>;

/**
 * The family-C tone mapping — display-only, over the SAME verdict words
 * `comparisonVerdictLabels` always rendered: a real containment/match wears
 * the within tone, a real outside the outside tone, points to check stay neutral.
 */
const COMPARISON_VERDICT_TONE: Record<ComparisonRow["verdict"], MatchListRow["tone"]> = {
  inside: "within",
  match: "within",
  outside: "outside",
  confirm: "neutral",
  undisclosed: "neutral",
  unknown: "neutral",
};

/**
 * Comparison: the candidate
 * arm's preference⇄job comparison on the shared `MatchList`.
 */
function ComparisonStack({ prefs, job }: { prefs: ComparisonPrefs; job: JobFacts }) {
  const { t, i18n } = useTranslation("decisions");
  const verdictLabels = comparisonVerdictLabels(t);
  const itemLabels = comparisonItemLabels(t);
  const rows: MatchListRow[] = buildComparisonRows(t, i18n.language, prefs, job).map((row) => ({
    key: row.key,
    item: itemLabels[row.key],
    verdict: verdictLabels[row.verdict],
    tone: COMPARISON_VERDICT_TONE[row.verdict],
    sides: [
      { label: t("comparison.header.mine"), value: row.mine },
      { label: t("comparison.header.theirs"), value: row.theirs },
    ],
  }));
  return <MatchList rows={rows} testId="comparison-table" />;
}

/**
 * Read-only comparison between proposed slots and candidate availability —
 * the shared stack: row = slot label + treatment word leading,
 * the availability line under it.
 */
function SlotComparisonStack({
  slots,
  availabilitySlots,
  timeZone,
  leadTime,
}: {
  slots: { slotId: string; startsAt: string | Date; endsAt: string | Date | null }[];
  availabilitySlots: AvailabilitySlotOutput[];
  timeZone: string | null;
  leadTime: InterviewLeadTime | null;
}) {
  const { t, i18n } = useTranslation("decisions");
  const deviceTimeZone = useDeviceTimeZone();
  const effectiveTimeZone = timeZone ?? deviceTimeZone;
  const intervals = availabilitySlots.map((slot) => ({
    startsAt: new Date(slot.startsAt),
    endsAt: new Date(slot.endsAt),
  }));
  const unfiltered = intervals.length === 0;
  // With the availability filter active, hold slots that fall inside the minimum
  // notice period just like other unsuitable slots. Still show the actual availability
  // coverage.
  const boundary = leadTimeBoundary(
    new Date(),
    leadTime ?? DEFAULT_INTERVIEW_LEAD_TIME,
    effectiveTimeZone,
  );
  const coveringInterval = (slot: (typeof slots)[number]) =>
    intervals.find((interval) =>
      interviewSlotWithinAvailability(
        {
          startsAt: new Date(slot.startsAt),
          endsAt: slot.endsAt === null ? null : new Date(slot.endsAt),
        },
        [interval],
      ),
    );
  const label = (startsAt: Date, endsAt: Date | null) =>
    formatSlotLabel(
      startsAt,
      endsAt,
      effectiveTimeZone,
      i18n.language,
      t("profile:editor.period.rangeSeparator"),
    );
  const rows: MatchListRow[] = slots.map((slot) => {
    const covered = unfiltered ? undefined : coveringInterval(slot);
    const beforeBoundary = new Date(slot.startsAt).getTime() < boundary.getTime();
    return {
      key: `slot-${slot.slotId}`,
      item: label(new Date(slot.startsAt), slot.endsAt === null ? null : new Date(slot.endsAt)),
      verdict:
        unfiltered || (covered !== undefined && !beforeBoundary)
          ? t("slotTable.selectable")
          : t("slotTable.held"),
      tone: "neutral",
      sides: [
        {
          label: t("slotTable.header.availability"),
          value: unfiltered
            ? t("slotTable.unregistered")
            : covered !== undefined
              ? t("slotTable.covered", {
                  interval: label(new Date(covered.startsAt), new Date(covered.endsAt)),
                })
              : t("slotTable.uncovered"),
        },
      ],
    };
  });
  const availabilityNote = unfiltered
    ? t("card.slotsUnfilteredNote")
    : t("slotTable.registeredNote");
  return (
    <>
      <MatchList rows={rows} testId="slot-comparison-table" />
      <p className="m-0 mt-2 text-fg-faint text-sub" data-testid="slot-availability-note">
        {availabilityNote}{" "}
        <Link to="/calendar" className={cn(LINK_CLASSES, "text-sub")}>
          {unfiltered ? t("card.slotsAvailabilityLink") : t("slotTable.availabilityReviewLink")}
        </Link>
      </p>
    </>
  );
}

/**
 * Show that the company recorded an agreement and link to the conversation for the
 * terms. After a response, show the history entry for proceeding or an
 * answered status for declining. No job comparison applies.
 */
export function AgreementContextSection({
  view,
}: {
  view: Extract<CandidateDetailView, { kind: "agreement" }>;
}) {
  const { t } = useTranslation("decisions");
  return (
    <section className="rounded-card border border-border-soft bg-surface p-5 shadow-card">
      <p className={KICKER_CLASSES}>{t("detail.contextHeading")}</p>
      <p className="m-0 text-body text-fg" data-testid="agreement-context">
        {t("card.agreementRecordedLine")}
      </p>
      <p className="m-0 mt-1 text-fg-muted text-meta">{t("card.agreementBrief")}</p>
      <p className="m-0 mt-2">
        <Link
          to={`/conversations/${view.decision.threadId}`}
          className={cn(STANDALONE_LINK_CLASSES, "text-meta")}
          data-testid="agreement-thread-link"
        >
          {t("card.agreementOpenChat")}
        </Link>
      </p>
    </section>
  );
}

/**
 * The frame consultation's evidence: the jobs exactly ONE axis of
 * the person's own search frame keeps out — company, title, and the stored
 * standing's band, ranking order. Each row carries the exit-② door (put just
 * this one on the agent's radar without widening the frame); the axis-level
 * exits live on the decision rail. Every row shown here is logged as
 * `web:frame-consult` exposure by the loader (ADR-0072 exposure-or-fail).
 */
export function FrameContextSection({
  view,
}: {
  view: Extract<CandidateDetailView, { kind: "frame" }>;
}) {
  const { t } = useTranslation("decisions");
  const itemLabels = comparisonItemLabels(t);
  // Exit ② posts to the seat's OWN action (absolute path, so the row works
  // from any host) — the existing interest verb plus the axis's dismissal
  // row, then back to the queue.
  const seatAction = `/decisions/frame/${view.decision.ref}`;
  return (
    <section className="rounded-card border border-border-soft bg-surface p-5 shadow-card">
      <p className={KICKER_CLASSES}>
        {t("detail.frameListHeading", { condition: itemLabels[view.decision.ref] })}
      </p>
      <ul className="m-0 list-none space-y-3 p-0" data-testid="frame-consult-list">
        {view.jobs.map((job) => (
          <li
            key={job.jobId}
            className="flex flex-wrap items-center gap-x-2 gap-y-1"
            data-testid={`frame-consult-job-${job.jobId}`}
          >
            <span className="font-semibold text-body text-fg">{job.companyName}</span>
            <span className="text-fg-muted text-meta">{job.jobTitle}</span>
            <MatchScoreBandChip band={job.band} />
            <Form method="post" action={seatAction} className="contents">
              <input type="hidden" name="_action" value="frame-interest" />
              <input type="hidden" name="jobId" value={job.jobId} />
              <button
                type="submit"
                className={cn(STANDALONE_LINK_CLASSES, "px-1 text-meta")}
                data-testid={`frame-consult-interest-${job.jobId}`}
              >
                {t("action.frameInterest")}
              </button>
            </Form>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The decision's job card plus the published-posting door (`?from=decide`). */
export function DecisionJobSection({ view }: { view: CandidateJobDecisionView }) {
  const { t } = useTranslation("decisions");
  return (
    <section className="rounded-card border border-border-soft bg-surface p-5 shadow-card">
      <p className={KICKER_CLASSES}>{t("detail.jobHeading")}</p>
      <JobFactsCard
        job={view.job}
        companyName={view.kind === "slot" ? null : view.decision.subject.companyName}
      />
      {/* Link to the full posting only while it is published; the full
            surface intentionally returns 404 for gone or unpublished jobs. */}
      {view.job?.published ? (
        <p className="m-0 mt-2">
          <Link
            to={`/search/${view.kind === "slot" ? view.jobId : view.decision.jobId}?from=decide&d=${view.kind}/${view.decision.ref}`}
            className={cn(STANDALONE_LINK_CLASSES, "text-meta")}
            data-testid="view-posting-link"
          >
            {t("detail.viewPosting")}
          </Link>
        </p>
      ) : view.kind === "continue" && view.decision.threadId !== null ? (
        // The interview referred to the agreed terms (ADR-0229): the door is
        // their chat, where the posting's would have been (D-061).
        <p className="m-0 mt-2">
          <Link
            to={`/conversations/${view.decision.threadId}`}
            className={cn(STANDALONE_LINK_CLASSES, "text-meta")}
            data-testid="continue-thread-link"
          >
            {t("card.agreementOpenChat")}
          </Link>
        </p>
      ) : null}
    </section>
  );
}

/** The proof card: slot⇄availability for slot decisions, preference⇄job otherwise. */
export function DecisionProofSection({ view }: { view: CandidateJobDecisionView }) {
  const { t } = useTranslation("decisions");
  return (
    <section className="rounded-card border border-border-soft bg-surface p-5 shadow-card">
      {view.kind === "slot" ? (
        <>
          <p className={KICKER_CLASSES}>{t("detail.proofHeadingSlots")}</p>
          <SlotComparisonStack
            slots={view.decision.slots}
            availabilitySlots={view.availabilitySlots}
            timeZone={view.timeZone}
            leadTime={view.leadTime}
          />
        </>
      ) : view.job !== null ? (
        <>
          <p className={KICKER_CLASSES}>{t("detail.proofHeadingComparison")}</p>
          <ComparisonStack prefs={view.prefs} job={view.job} />
        </>
      ) : (
        <p className="m-0 text-fg-muted text-meta">{t("detail.jobGone")}</p>
      )}
    </section>
  );
}
