import type {
  CandidacyState,
  CandidateDecisionKind,
  EmployerDecisionKind,
  EvaluationRequestStatus,
  ThreadWorkStatus,
} from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { useDeviceTimeZone } from "../../lib/use-device-time-zone";
import { formatZonedDateTime } from "../../lib/zoned-time";
import { workStatusLabel } from "../message-labels";
import { STAFF_DECISIONS_HREF } from "../../lib/staff-home";
import { ButtonLink } from "../ui/button";
import { cn, FOCUS_RING } from "../ui/cn";
import { StateChip } from "../ui/state-chip";

/**
 * The settled-decision fold (spec R4): a decided ref's landing stops
 * redirecting away and explains that the decision is complete. Show the current
 * state in the label modules' own vocabulary, plus two doors (the subject's
 * room, the decision log). Deliberately renders NO decision actions: an old
 * mail's CTA cannot be recalled, so the landing must tell the present
 * instead of re-offering the past. One component for the standalone page
 * and the panel (the walk's face when someone else already decided).
 * State vocabulary rides the existing label modules only — `StateChip`
 * (candidacy), `workStatusLabel` (thread) — never inline spellings (§11).
 */

/** The current-state line, per subject family (serializable loader data). */
type DecisionFoldState =
  | {
      family: "candidacy";
      state: CandidacyState;
      /**
       * The newest funnel transition. `actorName` is non-null only where the
       * reading surface already resolves actor names (the employer detail);
       * candidate-side reads carry no staff names — the engagement
       * timeline's disclosure posture.
       */
      lastTransition: {
        toState: CandidacyState;
        occurredAt: string;
        actorName: string | null;
      } | null;
    }
  | { family: "thread"; status: ThreadWorkStatus }
  | {
      family: "evaluation";
      status: EvaluationRequestStatus;
      itemCount: number;
      evaluatedCount: number;
    };

/** Where the room door leads — picks the door's own label. */
type DecisionFoldDoor = "candidacy" | "engagement" | "thread" | "scout" | "evaluation";

export interface DecisionFoldView {
  kind: "fold";
  /** The decision kind the URL names (breadcrumb / panel label material). */
  decisionKind: EmployerDecisionKind | CandidateDecisionKind;
  /** The settled decision's subject (title material); null falls to the kind label. */
  title: string | null;
  subtitle: string | null;
  state: DecisionFoldState;
  /** The subject's room door; null when no room surface serves the subject. */
  room: { href: string; door: DecisionFoldDoor } | null;
}

const LOG_LINK_CLASSES = cn(
  "coarse-hit-target inline-flex items-center justify-center rounded-input border border-border-soft bg-surface px-4 py-1.5 text-body text-fg no-underline hover:bg-ink-tint",
  FOCUS_RING,
);

function FoldStateLine({ state }: { state: DecisionFoldState }) {
  const { t, i18n } = useTranslation("decisions");
  const timeZone = useDeviceTimeZone();
  if (state.family === "candidacy") {
    const last = state.lastTransition;
    return (
      <div className="flex flex-wrap items-center gap-2.5">
        <StateChip state={state.state} data-testid="fold-state-chip" />
        {last !== null ? (
          <span className="text-fg-muted text-meta" data-testid="fold-last-transition">
            {last.actorName !== null
              ? t("fold.updatedBy", {
                  actor: last.actorName,
                  when: formatZonedDateTime(new Date(last.occurredAt), timeZone, i18n.language),
                })
              : t("fold.updatedAt", {
                  when: formatZonedDateTime(new Date(last.occurredAt), timeZone, i18n.language),
                })}
          </span>
        ) : null}
      </div>
    );
  }
  if (state.family === "thread") {
    return (
      <p className="m-0 text-body text-fg" data-testid="fold-state-line">
        {t("fold.threadState", { status: workStatusLabel(t, state.status) })}
      </p>
    );
  }
  // Literal keys — the extraction tool cannot discover template keys.
  const evaluationLine: Record<EvaluationRequestStatus, string> = {
    open: t("fold.evaluation.open", { evaluated: state.evaluatedCount, total: state.itemCount }),
    completed: t("fold.evaluation.completed", {
      evaluated: state.evaluatedCount,
      total: state.itemCount,
    }),
    canceled: t("fold.evaluation.canceled"),
  };
  return (
    <p className="m-0 text-body text-fg" data-testid="fold-state-line">
      {evaluationLine[state.status]}
    </p>
  );
}

/**
 * The fold face. No `DecisionActions`, no forms — the only interactive
 * elements are the two keyboard-reachable doors.
 */
export function DecisionFold({
  view,
  logHref = `${STAFF_DECISIONS_HREF}?tab=log`,
}: {
  view: DecisionFoldView;
  /**
   * The history door. The candidate callers pass their own log under
   * `/decisions`; staff keep the default; `null` draws no door — the
   * evaluator has no history face (D-191), and the room door stays.
   */
  logHref?: string | null;
}) {
  const { t } = useTranslation("decisions");
  // Literal keys — the extraction tool cannot discover template keys.
  const doorLabels: Record<DecisionFoldDoor, string> = {
    candidacy: t("fold.door.candidacy"),
    engagement: t("fold.door.engagement"),
    thread: t("fold.door.thread"),
    scout: t("fold.door.scout"),
    evaluation: t("fold.door.evaluation"),
  };
  return (
    <section
      className="space-y-4 rounded-card border border-border-soft bg-surface p-5 shadow-card"
      data-testid="decision-fold"
    >
      <p className="text-body text-fg" data-testid="fold-declaration">
        {t("fold.done")}
      </p>
      <FoldStateLine state={view.state} />
      <p className="flex flex-wrap gap-2.5">
        {view.room !== null ? (
          <ButtonLink to={view.room.href} variant="solid" data-testid="fold-room-door">
            {doorLabels[view.room.door]}
          </ButtonLink>
        ) : null}
        {logHref === null ? null : (
          <Link to={logHref} className={LOG_LINK_CLASSES} data-testid="fold-log-door">
            {t("fold.door.log")}
          </Link>
        )}
      </p>
    </section>
  );
}
