import type { EmployerDecision } from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { useDeviceTimeZone } from "../../lib/use-device-time-zone";
import { formatSlotLabel, formatZonedDateTime } from "../../lib/zoned-time";
import { candidacyStateLabel } from "../candidacy-labels";
import type { AdvanceVerdict } from "../../employer-decisions.server";
import type { JobConditionRowView } from "../../lib/job-condition-rows";
import type { JobFitViewState } from "../../lib/job-fit-view";
import { CriteriaList } from "../criteria-list";
import { AdvanceVerdictLine, NoScheduleLines } from "../employer-decision-card";
import { JobConditionList } from "../job-condition-list";
import { MatchBandConditions, MatchBandFit } from "../match-bands";
import { Button, ButtonLink } from "../ui/button";
import { cn, STANDALONE_LINK_CLASSES } from "../ui/cn";

/**
 * The staff decision detail's context parts, extracted verbatim
 * from `routes/decision-detail.tsx` so the list-over-panel can render the
 * SAME evidence next to the same card. Display-only: every fact arrives
 * from the standalone route's loader (the single origin the panel reads
 * through its fetcher); no fold, no predicate is called here.
 */

const KICKER_CLASSES = "m-0 mb-2 text-fg-faint text-sub";
const LINK_CLASSES = STANDALONE_LINK_CLASSES;

export interface CandidacyTransitionRow {
  occurredAt: string;
  toState: string;
}

/**
 * Fit and criteria: the two viewpoint bands over the decision's
 * (person × job) pair, with the criteria inspection table under job fit. Each
 * piece degrades silently when its material is absent; an absent verdict is
 * already worded by `AdvanceVerdictLine`, so this block adds nothing then.
 */
function DecisionFitInspection({
  verdict,
  fit,
  jobId = null,
  conditions = null,
}: {
  verdict: AdvanceVerdict | null;
  fit: JobFitViewState | null;
  /** Use the job ID to link to the missing brief editor (`/jobs/:id/tell`). */
  jobId?: string | null;
  /** Show registered conditions after the preference summary when present (D-068). */
  conditions?: JobConditionRowView[] | null;
}) {
  const hasBandB = verdict !== null && verdict.absent === undefined;
  const hasConditions = conditions !== null && conditions.length > 0;
  const isMaterialAbsent = fit === null && !hasBandB && !hasConditions;
  if (isMaterialAbsent) return null;
  return (
    <div className="mt-3 flex flex-col gap-2" data-testid="decision-fit-inspection">
      {fit !== null && fit.kind === "ready" ? (
        <MatchBandFit
          fit={{
            reading: fit.fit.reading,
            supports: fit.fit.supports,
            unknown: fit.fit.unknown,
          }}
        />
      ) : null}
      {fit !== null ? (
        <CriteriaList state={fit} {...(jobId !== null && { briefHref: `/jobs/${jobId}/tell` })} />
      ) : null}
      {hasBandB ? (
        <MatchBandConditions assessment={verdict.assessment} reading={verdict.reading} />
      ) : null}
      <JobConditionList rows={conditions ?? []} testId="decision-condition-list" />
    </div>
  );
}

/**
 * Selection context uses candidacy transition history. The verdict
 * line is the SAME component the cards render, and the candidate
 * door leads to the full material — the room, `?job=`-anchored.
 */
export function AdvanceContext({
  decision,
  transitions,
  verdict,
  timeZone,
  fit = null,
  conditions = null,
}: {
  decision: EmployerDecision & { kind: "advance" };
  transitions: CandidacyTransitionRow[];
  verdict: AdvanceVerdict | null;
  timeZone: string;
  /** Criteria table data. Null if this pair has no judgment. */
  fit?: JobFitViewState | null;
  /** Registered conditions. Null when the loader found none. */
  conditions?: JobConditionRowView[] | null;
}) {
  const { t, i18n } = useTranslation("staffDecisions");
  const { t: tPipeline } = useTranslation("pipeline");
  const dateTimeLabel = (value: string | Date) =>
    formatZonedDateTime(new Date(value), timeZone, i18n.language);
  return (
    <section className="rounded-card border border-border-soft bg-surface p-5 shadow-card">
      <p className={KICKER_CLASSES}>{t("detail.advanceHeading")}</p>
      <p className="m-0 text-body text-fg" data-testid="advance-state">
        {t("detail.advanceContext", {
          state: candidacyStateLabel(tPipeline, decision.state),
        })}
      </p>
      {verdict !== null ? <AdvanceVerdictLine verdict={verdict} /> : null}
      <DecisionFitInspection
        verdict={verdict}
        fit={fit}
        jobId={decision.jobId}
        conditions={conditions}
      />
      {transitions.length > 0 ? (
        <ul className="m-0 mt-3 list-none space-y-1 p-0" data-testid="advance-transitions">
          {transitions.map((row) => (
            <li
              key={`${row.occurredAt}:${row.toState}`}
              className="flex flex-wrap items-baseline gap-x-2 text-sub"
            >
              <span className="text-fg-faint">{dateTimeLabel(row.occurredAt)}</span>
              <span className="text-fg">
                {candidacyStateLabel(
                  tPipeline,
                  row.toState as Parameters<typeof candidacyStateLabel>[1],
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {/* A neutral door to the candidacy's room; deciding stays here. */}
      {decision.jobId !== null ? (
        <p className="m-0 mt-3">
          <Link
            to={`/jobs/${decision.jobId}/pipeline/${decision.ref}`}
            className={cn(LINK_CLASSES, "text-meta")}
            data-testid="advance-room-door"
          >
            {t("detail.openCandidacyRoom")}
          </Link>
        </p>
      ) : null}
      {/* The judgment material's full volume: the candidate's room, anchored
          on this job. The door renders whenever the person axis
          resolves — the room itself gates what it shows. */}
      {decision.subject.personId !== null && decision.jobId !== null ? (
        <p className="m-0 mt-2">
          <Link
            to={`/candidates/${decision.subject.personId}?job=${decision.jobId}`}
            className={cn(LINK_CLASSES, "text-meta")}
            data-testid="advance-candidate-door"
          >
            {t("detail.openCandidateRoom")}
          </Link>
        </p>
      ) : null}
    </section>
  );
}

/**
 * Candidate-agreed scheduling slots rendered as facts only — or, on the
 * no-schedule shape (D-139), the card's own three lines (body, fact,
 * quoted words) in the slot list's place: the same components, so the
 * detail and the card cannot word one fact two ways.
 */
export function ScheduleContext({
  decision,
}: {
  decision: EmployerDecision & { kind: "schedule" };
}) {
  const { t, i18n } = useTranslation("staffDecisions");
  const deviceTimeZone = useDeviceTimeZone();
  return (
    <section className="rounded-card border border-border-soft bg-surface p-5 shadow-card">
      <p className={KICKER_CLASSES}>{t("detail.scheduleHeading")}</p>
      {decision.cancelled != null ? (
        <NoScheduleLines decision={decision} cancelled={decision.cancelled} />
      ) : (
        <>
          <p className="m-0 text-body text-fg">{t("detail.scheduleContext")}</p>
          <ul className="m-0 mt-3 list-none space-y-1 p-0" data-testid="schedule-slots">
            {decision.slots.map((slot) => (
              <li key={slot.slotId} className="text-fg text-meta">
                {formatSlotLabel(
                  new Date(slot.startsAt),
                  slot.endsAt === null ? null : new Date(slot.endsAt),
                  deviceTimeZone,
                  i18n.language,
                  t("profile:editor.period.rangeSeparator"),
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {/* A neutral door to the candidacy's room; deciding stays here. */}
      {decision.jobId !== null ? (
        <p className="m-0 mt-3">
          <Link
            to={`/jobs/${decision.jobId}/pipeline/${decision.ref}`}
            className={cn(LINK_CLASSES, "text-meta")}
            data-testid="schedule-room-door"
          >
            {t("detail.openCandidacyRoom")}
          </Link>
        </p>
      ) : null}
    </section>
  );
}

/**
 * Evaluation stays in its dedicated workspace — the one door, on the Button
 * face (`ButtonLink`) with no explaining sentence: the verb says
 * where it goes. (The reply card decides inline, so no
 * reply door exists any more.) Out of turn the verb keeps its place and
 * words as a disabled `Button`: the workspace answers only the evaluator,
 * the requester and an admin.
 */
export function StaffDecisionDoor({
  decision,
  disabled = false,
}: {
  decision: EmployerDecision;
  disabled?: boolean;
}) {
  const { t } = useTranslation("staffDecisions");
  return (
    <section className="rounded-card border border-border-soft bg-surface p-5 shadow-card">
      <p className="m-0">
        {disabled ? (
          <Button variant="solid" disabled data-testid="decision-evaluate-door">
            {t("action.writeEvaluation")}
          </Button>
        ) : (
          <ButtonLink
            to={`/evaluation-requests/${decision.ref}`}
            variant="solid"
            data-testid="decision-evaluate-door"
          >
            {t("action.writeEvaluation")}
          </ButtonLink>
        )}
      </p>
    </section>
  );
}

/** Non-addressees receive neutral assignment information and no enabled actions. */
export function StaffNotMineBanner({ decision }: { decision: EmployerDecision }) {
  const { t } = useTranslation("staffDecisions");
  const addresseeNames = decision.addressees
    .map((entry) => t("detail.addresseeName", { name: entry.name }))
    .join(t("detail.addresseeJoin"));
  return (
    <p
      className="rounded-card border border-border-soft bg-ink-tint px-4 py-2.5 text-fg text-meta"
      data-testid="decision-not-mine"
    >
      {t("detail.notMine", { names: addresseeNames })}
    </p>
  );
}
