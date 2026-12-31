import type {
  CandidateProposalDecision,
  JobFrameListRow,
  JobPosting,
  PublicJobPostingView,
} from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { decisionChipLabel, decisionKindLabels } from "./candidate-journey-labels";
import { suggestionTitle } from "./candidate-suggestions";
import { DecisionCard } from "./decision-card";
import {
  type CandidateDetailView,
  DecisionJobSection,
  DecisionProofSection,
  FrameContextSection,
} from "./decision-detail/candidate-context";
import { DecisionFold } from "./decision-detail/decision-fold";
import { JobPostingBody } from "./job-posting-body";
import type { ListDetailPanelHost, PanelAnswer } from "./list-detail-panel";
import { candidateDecisionsHref } from "../lib/candidate-home";
import { CANDIDATE_PANEL_GRAMMAR, type PanelSelection } from "./panel-params";
import { PublicJobFaceCard } from "./public-job-face-card";
import { SlideOverTitle } from "./ui/slide-over";

/**
 * The candidate queue's panel adapter: the shared kernel walks the queue,
 * and this host renders the SAME decision card the queue shows (the
 * reference implementation untouched) over the standalone detail's context
 * parts. Its `?panel=` grammar is the candidate registry — `<kind>:<ref>`
 * only; a bare UUID stays closed.
 *
 * The match card is the one kind with no seat under Decisions (ADR-0235 §2:
 * the job page is the match's own page), so its panel is a READING of that
 * page — the job page's loader answers `_panel=1` with the body's material
 * and the host draws {@link JobPostingBody} with no hands (the hands stay
 * on the card beneath and Expand opens the full page). Its view lives in
 * {@link CandidateMatchPanelView}, not in the seats' union.
 */

/**
 * The job page loader's panel answer for a match (`/search/:jobId?_panel=1`):
 * the body's material — the public projection (ADR-0082), never the posting
 * itself — or the stated face of a stopped recruitment (D-084), which the
 * panel says in the same words as the page opened by Expand.
 */
export type CandidateMatchPanelView =
  | {
      kind: "match";
      jobId: string;
      title: string;
      organizationName: string;
      posting: PublicJobPostingView;
      companyIntro: string | null;
      materialRequirements: JobPosting["materialRequirements"];
      otherJobs: JobFrameListRow[];
    }
  | { kind: "match-face"; face: "closed" | "paused"; title: string; organizationName: string };

type CandidatePanelView = CandidateDetailView | CandidateMatchPanelView;

/** The candidate detail loaders' panel shape (`_panel=1`). */
interface CandidateDecisionPanelData {
  realm: "candidate";
  view: CandidatePanelView | null;
}

function viewOf(data: PanelAnswer | undefined): CandidatePanelView | null {
  return data === undefined ? null : (data as CandidateDecisionPanelData).view;
}

function isMatchView(view: CandidatePanelView): view is CandidateMatchPanelView {
  return view.kind === "match" || view.kind === "match-face";
}

function CandidatePanelHeader({
  selection,
  data,
}: {
  selection: PanelSelection;
  data: PanelAnswer | undefined;
}) {
  const { t } = useTranslation("decisions");
  const view = viewOf(data);
  if (view === null) {
    // Pending, not read or not found: the kind the selection opened names
    // the panel, in the words of its Decisions tab.
    const kindLabels: Partial<Record<string, string>> = decisionKindLabels(t);
    return (
      <SlideOverTitle data-testid="panel-title">
        {(selection.kind === "decision" ? kindLabels[selection.decisionKind] : undefined) ??
          t("detail.heading")}
      </SlideOverTitle>
    );
  }
  if (isMatchView(view)) {
    // The job page's headline words: the job's name, then the company.
    return (
      <>
        <SlideOverTitle data-testid="panel-title">{view.title}</SlideOverTitle>
        <p className="m-0 text-fg-muted text-sub" data-testid="panel-sentence">
          {view.organizationName}
        </p>
      </>
    );
  }
  if (view.kind === "fold") {
    // A settled ref mid-walk: the subject still names the panel.
    return (
      <SlideOverTitle data-testid="panel-title">
        {view.fold.title ?? t("detail.heading")}
      </SlideOverTitle>
    );
  }
  // The standalone page's title words: the counterpart leads, the slot arm
  // falls back to the job title, the fact arm names the request; the kind
  // label is the one-line sentence.
  const kindLabel = decisionChipLabel(t, view.decision);
  return (
    <>
      <SlideOverTitle data-testid="panel-title">
        {view.kind === "slot"
          ? (view.jobTitle ?? kindLabel)
          : view.kind === "fact"
            ? suggestionTitle(t, view.decision.suggestion, view.sourceNames)
            : view.decision.subject.companyName}
      </SlideOverTitle>
      <p className="m-0 text-fg-muted text-sub" data-testid="panel-sentence">
        {kindLabel}
      </p>
    </>
  );
}

function PanelNotFound() {
  const { t } = useTranslation("decisions");
  return (
    <p className="m-0 text-body text-fg-muted" data-testid="panel-not-found">
      {t("detail.notFound")}
    </p>
  );
}

/**
 * The match panel's body — the job page's body with no hands (the card
 * beneath the panel keeps them), or the stopped recruitment's face without
 * its action (Expand opens the page that carries it). The job page draws this
 * too for a hand-typed `?_panel=1` document request.
 */
export function CandidateMatchPanelBody({ view }: { view: CandidateMatchPanelView | null }) {
  if (view === null) return <PanelNotFound />;
  if (view.kind === "match-face") {
    return (
      <PublicJobFaceCard
        kind={view.face}
        title={view.title}
        organizationName={view.organizationName}
        data-testid={`panel-job-${view.face}`}
      />
    );
  }
  return (
    <JobPostingBody
      view={view.posting}
      companyIntro={view.companyIntro}
      materialRequirements={view.materialRequirements}
      otherJobs={view.otherJobs}
      carry=""
    />
  );
}

function CandidatePanelBody({
  view,
  onDecided,
  onProposalSettled,
}: {
  view: CandidatePanelView | null;
  onDecided: () => void;
  onProposalSettled?: (decision: CandidateProposalDecision) => void;
}) {
  if (view === null) return <PanelNotFound />;
  if (isMatchView(view)) return <CandidateMatchPanelBody view={view} />;
  if (view.kind === "fold") {
    // The walk's settled face (R4): the same fold as the standalone page.
    return <DecisionFold view={view.fold} logHref={candidateDecisionsHref({ tab: "log" })} />;
  }
  return (
    <>
      {/* Only Expand in the header opens the full page. */}
      <DecisionCard
        decision={view.decision}
        availabilitySlots={view.kind === "slot" ? view.availabilitySlots : []}
        timeZone={view.kind === "slot" ? view.timeZone : null}
        leadTime={view.kind === "slot" ? view.leadTime : null}
        // The fact seat never opens as a panel either (the grammar takes only row-id refs, so a hand-typed
        // `fact:<ref>` stays closed); this arm keeps the type honest, and
        // should a view ever arrive it renders the card read-only — no
        // actions, only Expand in the header to open the page.
        {...(view.kind === "fact" && {
          factAnswer: { sourceNames: view.sourceNames, readOnly: true },
        })}
        detailHref={null}
        onDecided={() => onDecided()}
        // A proposal settled by an interested answer: the list
        // beneath keeps the item with its chat door, then the walk advances.
        onProposalSettled={(settled) => {
          onProposalSettled?.(settled);
          onDecided();
        }}
      />
      {view.kind === "frame" ? (
        // The frame seat never opens as a panel (its queue door navigates to
        // the standalone seat — the exits post to that route's own action);
        // this arm keeps the type honest should a hand-typed panel param
        // reach here, rendering the same evidence read-only.
        <FrameContextSection view={view} />
      ) : view.kind === "proposal" || view.kind === "agreement" || view.kind === "fact" ? null : ( // The proposal's terms and the agreement have no job; the fact card is the whole seat.
        <>
          <DecisionJobSection view={view} />
          <DecisionProofSection view={view} />
        </>
      )}
    </>
  );
}

export const CANDIDATE_DECISIONS_PANEL_HOST: ListDetailPanelHost = {
  grammar: CANDIDATE_PANEL_GRAMMAR,
  renderHeader: (selection, data) => <CandidatePanelHeader selection={selection} data={data} />,
  renderBody: (_selection, data, env) => (
    <CandidatePanelBody
      view={viewOf(data)}
      onDecided={env.onDecided}
      {...(env.onProposalSettled !== undefined && { onProposalSettled: env.onProposalSettled })}
    />
  ),
  // The job evidence sits IN the body parts; no reference stack overlays a
  // candidate panel, so there is no supply (and nothing to prefetch).
  referenceJobIdOf: () => null,
  decisionRealm: "candidate",
};

/**
 * The candidate home's host: the same adapter with the grammar narrowed to
 * the match card. The home's other kinds open their panel on the queue
 * (`/decisions?panel=`, the loop entrance), so a hand-typed `?panel=slot:…`
 * on the home stays closed instead of drawing a third face nobody designed.
 */
export const CANDIDATE_HOME_PANEL_HOST: ListDetailPanelHost = {
  ...CANDIDATE_DECISIONS_PANEL_HOST,
  grammar: { person: false, decisionKinds: ["match"] },
};
