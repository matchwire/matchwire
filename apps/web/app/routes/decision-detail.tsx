import { loadInterestPreviews } from "../interest-preview.server";
import type {
  CandidateDecision,
  CandidateProposalDecision,
  EmployerDecision,
  JobEvalAspect,
} from "@matchwire/schema";
import {
  candidateDecisionKindSchema,
  employerDecisionKindSchema,
  JOB_FRAME_AXES,
  type JobFrameAxis,
  SUGGESTION_SOURCE_REF_MAX_LENGTH,
  suggestionRuleKeySchema,
} from "@matchwire/schema";
import { type CSSProperties, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  data,
  redirect,
  Link,
  type ShouldRevalidateFunction,
  useFetcher,
  useNavigate,
} from "react-router";
import { z } from "zod";
import { type CandidacyDetail, getDb, getOrgMembership } from "@matchwire/db";
import { candidateOnboardingLocation } from "../auth/return-to.server";
import { loadAvailabilityForDetail } from "../availability.server";
import { comparisonItemLabels, decisionChipLabel } from "../components/candidate-journey-labels";
import { FACT_TEXT_MAX_CHARS, suggestionTitle } from "../components/candidate-suggestions";
import { candidacyStateLabel, isActiveCandidacyState } from "../components/candidacy-labels";
import { Button } from "../components/ui/button";
import { DECIDE_HINT_STORAGE_KEY, DecideHint, useDismissedHint } from "../components/decide-hint";
import {
  AgreementContextSection,
  type CandidateDetailView,
  DecisionJobSection,
  DecisionProofSection,
  FrameContextSection,
} from "../components/decision-detail/candidate-context";
import { DecisionFold, type DecisionFoldView } from "../components/decision-detail/decision-fold";
import { DocJudgmentCard } from "../components/decision-detail/doc-judgment-card";
import { InterviewJudgmentCard } from "../components/decision-detail/interview-judgment-card";
import {
  DocMemoSection,
  InterviewEvaluationsSection,
} from "../components/decision-detail/interview-evaluation-rail";
import {
  AdvanceContext,
  type CandidacyTransitionRow,
  ScheduleContext,
  StaffDecisionDoor,
  StaffNotMineBanner,
} from "../components/decision-detail/staff-context";
import {
  DETAIL_LINK_CLASSES,
  DecisionActions,
  DecisionCard,
  settleProposal,
  useDecideSubmission,
} from "../components/decision-card";
import { DecisionFrame } from "../components/decision-frame";
import { EMPLOYER_ANSWER_ENTERS_LOG } from "../components/decision-toast-copy";
import {
  EmployerDecisionActions,
  EmployerDecisionCard,
  useEmployerDecideSubmission,
} from "../components/employer-decision-card";
import { employerDecisionKindLabels } from "../components/employer-journey-labels";
import { AppShell } from "../components/shell/app-shell";
import { ErrorFace } from "../components/shell/route-error";
import { PageHeader } from "../components/ui/page-header";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import {
  dismissOwnFrameConsultation,
  loadOwnFactSeat,
  loadOwnFrameConsultationSeat,
  loadDecisionJobFacts,
  loadOwnContinueDecision,
  loadOwnAgreementSeat,
  loadOwnProposalSeat,
  loadOwnSlotSeat,
} from "../decisions.server";
import { hasUnresolvedSummaryDraft } from "../import-tray.server";
import { appendProfileFact } from "../profile-entries.server";
import { recordSuggestionDismissal } from "../suggestions.server";
import { loadApplicationDetail } from "../applications.server";
import { expressInterest } from "../intent.server";
import { CANDIDATE_DECISIONS_HREF, candidateDecisionsHref } from "../lib/candidate-home";
import { STAFF_DECISIONS_HREF } from "../lib/staff-home";
import { isArmedPanelAckPass, isSelectionMove } from "../lib/selection-revalidate";
import { isSettingsOnlyChange } from "../lib/settings-revalidate";
import { guardRead, guardTransport, pageLoaderData } from "../lib/transport-failure";
import { useSendFailed } from "../lib/use-send-failed";
import {
  type AdvanceVerdict,
  type DecisionRecordView,
  decisionConditionSeat,
  getStaffDecisionDetail,
  resolveStaffMatchedDoor,
  type InterviewAdvanceView,
  loadDecisionRecordView,
  loadDocDecisionAspects,
  loadDecisionJobConditionRows,
  loadInterviewAdvanceView,
  loadStaffAdvanceVerdicts,
  loadStaffEvaluationRequestSummary,
  resolveDecisionFitPair,
} from "../employer-decisions.server";
import { loadMessageThread } from "../messages.server";
import { getInstance, getLocale } from "../i18n/i18next.server";
import { withDesiredOccupationNames } from "../occupation-names.server";
import { loadJobFitViewState } from "../job-fit.server";
import type { JobConditionRowView } from "../lib/job-condition-rows";
import type { JobFitViewState } from "../lib/job-fit-view";
import { comparisonPrefsOf } from "../lib/comparison-rows";
import { loadPipelineCandidacy } from "../pipeline.server";
import { loadProfile } from "../profile.server";
import { requireCandidateSession, signOutCandidateHeaders } from "../session.server";
import { loadCandidateShellData, loadStaffShellData } from "../shell.server";
import { getStaffTimeZone } from "../staff-availability.server";
import { isStaffDecisionsRequest, rescueLegacyDecisionsUrl } from "../staff-decisions-path.server";
import { requireStaffSession } from "../staff-session.server";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { isPanelRead } from "../components/panel-params";
import type { Route } from "./+types/decision-detail";

export function meta({ loaderData }: Route.MetaArgs) {
  // The shell-less panel shape carries no metaTitle (fetcher reads render no
  // document head); a not-found carries the not-found face's own title.
  const title =
    loaderData !== undefined && "metaTitle" in loaderData ? loaderData.metaTitle : "matchwire";
  return [{ title }];
}

/**
 * Never revalidate in place: a just-decided ref's loader answers
 * with the settled FOLD, so a re-read of the SAME href — the standalone
 * page's own submission revalidation, or a hosting panel's fetcher being
 * revalidated after an in-panel decide (fetcher revalidation carries no
 * formMethod) — would swap the page out from under the decider
 * mid-loop. The standalone page already leaves via its `onOk` navigation,
 * and the panel walks to the NEXT ref with a fresh explicit load; real URL
 * moves keep the default.
 *
 * A hosting panel's selection move (`?panel=` open/walk/close, the decision
 * ack's auto-advance among them) re-reads nothing either: the navigation
 * would wait for the read, and a slow read is the scrim's fuel
 * (`lib/selection-revalidate.ts`). The one in-place pass that does re-read is
 * the panel kernel's own armed ack refresh — it runs after the ack's move
 * landed, so the decided ref is no longer the one on screen, and it is how the
 * panel's resident reads learn of the decision. The shelf's poll arms the same
 * latch on a clock and is refused here: it can land between a decision's send
 * and its ack, and the fold it read would unmount the card before the ack.
 */
export const shouldRevalidate: ShouldRevalidateFunction = (args) => {
  if (args.formMethod !== undefined) return false;
  if (args.currentUrl.href === args.nextUrl.href) {
    return isArmedPanelAckPass(args.currentUrl, args.nextUrl)
      ? args.defaultShouldRevalidate
      : false;
  }
  // The candidate branch hosts the settings modal (AppShell renders it for
  // the candidate realm): a `?settings=`-only move re-runs no loader.
  if (isSettingsOnlyChange(args.currentUrl, args.nextUrl)) return false;
  if (isSelectionMove(args.currentUrl, args.nextUrl)) return false;
  return args.defaultShouldRevalidate;
};

/**
 * The detail page of both realms, registered twice like the list: the path
 * names the realm — `/decisions/:kind/:ref` is the candidate's and
 * `/org/decisions/:kind/:ref` is staff's (ADR-0240, D-126).
 *
 * Staff view pairs evidence with a decision pane that leads on narrow screens.
 * Staff review selection history, advance the selection, confirm times and
 * reply to candidates. Evaluations open on their own page.
 * Only the staff members addressed can act on a decision.
 * Single-item reads fail closed without an existence oracle.
 *
 * Candidate view combines evidence and actions. Invalid kind, another person's
 * reference, and absence share 404. Staff writes POST to `/org/decisions`, candidate writes to `/decisions`.
 */

const uuidSchema = z.uuid();

/**
 * The candidate candidacy-family fold (slot/continue): current state + the
 * newest transition, doors to the engagement room and the log. Candidate
 * reads resolve no staff actor names (the engagement timeline's disclosure
 * posture), so the transition line stays time-only.
 */
function candidacyFoldView(
  kind: "slot" | "continue",
  detail: CandidacyDetail,
  /** The word for an agreement seat's title (the label module's, never inline). */
  agreedTermsTitle: string | null = null,
): CandidateDetailView {
  const last = detail.transitions.at(-1);
  return {
    kind: "fold",
    fold: {
      kind: "fold",
      decisionKind: kind,
      title: detail.jobTitle ?? agreedTermsTitle,
      subtitle: null,
      state: {
        family: "candidacy",
        state: detail.state,
        lastTransition:
          last === undefined
            ? null
            : {
                toState: last.toState,
                occurredAt: new Date(last.occurredAt).toISOString(),
                actorName: null,
              },
      },
      // The seat's room: the job's engagement, or the agreement's chat (ADR-0229).
      room:
        detail.jobId !== null
          ? { href: `/engagements/${detail.jobId}`, door: "engagement" }
          : detail.threadId !== null
            ? { href: `/conversations/${detail.threadId}`, door: "scout" }
            : null,
    },
  };
}

type StaffDetailView =
  | {
      kind: "advance";
      decision: EmployerDecision & { kind: "advance" };
      transitions: CandidacyTransitionRow[];
      /** Server-folded verdict material; null when the leg computes none. */
      verdict: AdvanceVerdict | null;
      /** Verdict table material; null when this decision has no judged pair. */
      fit: JobFitViewState | null;
      /** Saved job conditions; null when the verdict is absent or the pair does not resolve. Staff-only wire. */
      conditions: JobConditionRowView[] | null;
      /** The applied leg's doc-lane aspect definitions; `[]` off that leg or when the job defines none. */
      docAspects: JobEvalAspect[];
      /** The post-interview leg's read-and-compare material; null off that leg. */
      interview: InterviewAdvanceView | null;
    }
  | { kind: "schedule"; decision: EmployerDecision & { kind: "schedule" } }
  | { kind: "reply" | "evaluate"; decision: EmployerDecision }
  /** A settled ref whose subject is still readable — the R4 fold, no actions. */
  | {
      kind: "fold";
      fold: DecisionFoldView;
      /** What the decision recorded (the latest row, any stage); null = no table renders. Staff-only wire. */
      record: DecisionRecordView | null;
    };

async function staffDetailLoader(
  request: Request,
  params: Route.LoaderArgs["params"],
  routerContext: Route.LoaderArgs["context"],
) {
  const session = await requireStaffSession(request);
  const { t } = getInstance(routerContext);
  const orgContext = { organizationId: session.organizationId };
  // A hosting panel's fetcher read (`_panel=1`) renders none of the shell
  // (org name, nav flags, badge count), so its three reads are skipped and
  // the answer is the shell-less panel shape. Both shapes read the roster
  // row: the gates below ask it who is reading.
  const panelRead = new URL(request.url).searchParams.get("_panel") === "1";
  const [shell, membership, timeZone] = await Promise.all([
    panelRead ? null : loadStaffShellData(session),
    getOrgMembership(getDb(), orgContext, { personId: session.personId }),
    // Load the saved zone; the component falls back to the device zone.
    getStaffTimeZone(session.personId),
  ]);
  const isEvaluator = membership?.role === "evaluator";
  // `isEvaluator` rides both shapes: the settled fold keys its history door
  // on it (D-191), and the panel's shell-less read has no shell to ask.
  const respond = (payload: { isAddressee: boolean; view: StaffDetailView | null }) =>
    shell === null
      ? { realm: "staff" as const, isEvaluator, timeZone, ...payload }
      : {
          realm: "staff" as const,
          metaTitle:
            payload.view === null
              ? t("common:notFound.metaTitle")
              : t("staffDecisions:detail.metaTitle"),
          shell,
          isEvaluator,
          timeZone,
          ...payload,
        };
  // Return status 404 with a null view so this standalone realm branch can render
  // an indistinguishable not-found inside the staff shell.
  const notFound = () => data(respond({ isAddressee: true, view: null }), { status: 404 });
  // A session whose person is not on this organization's roster reads no
  // decision of any kind (ADR-0185) — the same not-found, before the kind and
  // the ref are looked at, so the answer says nothing about what stands there.
  if (membership === null) return notFound();
  const kindParsed = employerDecisionKindSchema.safeParse(params.kind);
  if (!kindParsed.success || !uuidSchema.safeParse(params.ref).success) {
    return notFound();
  }
  const kind = kindParsed.data;
  // Evaluators may open only evaluation decisions; every other kind is an
  // indistinguishable 404 that exposes no management data.
  if (isEvaluator && kind !== "evaluate") return notFound();
  if (kind === "matched") {
    // The matched candidate's seat is the candidate detail page (the candidate realm's match → job
    // page rule): the standalone URL
    // moves there, and a panel read has no face to give.
    if (panelRead) return notFound();
    const door = await resolveStaffMatchedDoor(session, params.ref);
    if (door === null) return notFound();
    throw redirect(`/candidates/${door.personId}?job=${door.jobId}`);
  }
  const detail = await getStaffDecisionDetail(session, { kind, ref: params.ref });
  if (detail === null) {
    // A settled ref whose subject is still readable answers the FOLD (R4):
    // a 200 face that says the decision is done and shows the current
    // state — never the old history redirect (which erased the "what
    // happened" context) and never the 404 shape. Standalone and panel
    // reads share the same view; the walk shows the same face when
    // someone else decided mid-walk.
    if (kind === "advance" || kind === "schedule") {
      const candidacy = await loadPipelineCandidacy(orgContext, session.personId, params.ref);
      if (candidacy !== null) {
        const last = candidacy.detail.transitions.at(-1);
        const view: StaffDetailView = {
          kind: "fold",
          // The settled face shows what the decision recorded (the latest ledger row of ANY stage, kickered by its
          // stage) — the advance fold only; nothing recorded = no table.
          record: kind === "advance" ? await loadDecisionRecordView(session, params.ref) : null,
          fold: {
            kind: "fold",
            decisionKind: kind,
            title: candidacy.detail.personName,
            subtitle: candidacy.detail.jobTitle,
            state: {
              family: "candidacy",
              state: candidacy.detail.state,
              lastTransition:
                last === undefined
                  ? null
                  : {
                      toState: last.toState,
                      occurredAt: new Date(last.occurredAt).toISOString(),
                      actorName: last.actorName,
                    },
            },
            room: {
              href: `/jobs/${candidacy.detail.jobId}/pipeline/${params.ref}`,
              door: "candidacy",
            },
          },
        };
        return respond({ isAddressee: true, view });
      }
    }
    if (kind === "reply") {
      const thread = await loadMessageThread(orgContext, session.personId, params.ref);
      if (thread !== null) {
        const view: StaffDetailView = {
          kind: "fold",
          record: null,
          fold: {
            kind: "fold",
            decisionKind: kind,
            title: thread.candidateName,
            subtitle: thread.jobTitle,
            state: { family: "thread", status: thread.workstate.status },
            room: { href: `/messages/${params.ref}`, door: "thread" },
          },
        };
        return respond({ isAddressee: true, view });
      }
    }
    if (kind === "evaluate") {
      const summary = await loadStaffEvaluationRequestSummary(session, params.ref);
      if (summary !== null) {
        const view: StaffDetailView = {
          kind: "fold",
          record: null,
          fold: {
            kind: "fold",
            decisionKind: kind,
            title: null,
            subtitle: null,
            state: {
              family: "evaluation",
              status: summary.status,
              itemCount: summary.itemCount,
              evaluatedCount: summary.evaluatedCount,
            },
            room: { href: `/evaluation-requests/${params.ref}`, door: "evaluation" },
          },
        };
        return respond({ isAddressee: true, view });
      }
    }
    return notFound();
  }
  const isAddressee = detail.addressees.some((entry) => entry.personId === session.personId);

  if (detail.kind === "advance") {
    // The leg is the slot fact: a done slot means the
    // post-interview decision whatever the state stamp (the contract supplies
    // it only on a pre-offer candidacy); `applied` without one is document
    // screening.
    const doneSlot = detail.doneSlot ?? null;
    const appliedLeg = detail.state === "applied" && doneSlot === null;
    const [pipeline, verdicts, docAspects, interview] = await Promise.all([
      loadPipelineCandidacy(orgContext, session.personId, detail.ref),
      // The same server fold the cards read — one entry or none.
      loadStaffAdvanceVerdicts(session, [detail]),
      // The judgment card's form shape: the applied leg's doc-lane
      // definitions; every other leg renders no aspect section.
      appliedLeg && detail.jobId !== null
        ? loadDocDecisionAspects(session, detail.jobId)
        : Promise.resolve([]),
      // The post-interview leg's read-and-compare material: THIS
      // decision's slot only — the board, the question order, the doc memo.
      doneSlot !== null
        ? loadInterviewAdvanceView(session, {
            slotId: doneSlot.slotId,
            jobId: detail.jobId,
            candidacyId: detail.ref,
          })
        : Promise.resolve(null),
    ]);
    const fitPair = resolveDecisionFitPair(detail);
    const verdict = verdicts[detail.ref] ?? null;
    // Saved job conditions: read only under a non-absent verdict — the
    // room's openToWork gate, mirrored (`decisionConditionSeat`).
    const conditionSeat = decisionConditionSeat(detail, verdict);
    const [fit, conditions] = await Promise.all([
      fitPair === null ? Promise.resolve(null) : loadJobFitViewState(orgContext, fitPair),
      conditionSeat === null
        ? Promise.resolve(null)
        : loadDecisionJobConditionRows(session, conditionSeat),
    ]);
    const view: StaffDetailView = {
      kind: "advance",
      decision: detail,
      transitions: (pipeline?.detail.transitions ?? []).map((row) => ({
        occurredAt: new Date(row.occurredAt).toISOString(),
        toState: row.toState,
      })),
      verdict,
      fit,
      conditions,
      docAspects,
      interview,
    };
    return respond({ isAddressee, view });
  }
  if (detail.kind === "schedule") {
    const view: StaffDetailView = { kind: "schedule", decision: detail };
    return respond({ isAddressee, view });
  }
  const view: StaffDetailView = {
    kind: detail.kind as "reply" | "evaluate",
    decision: detail,
  };
  return respond({ isAddressee, view });
}

export async function loader({ request, params, context }: Route.LoaderArgs) {
  // The path names the realm: `/org/decisions/…` is the staff arm, `/decisions/…` the candidate's.
  if (isStaffDecisionsRequest(request)) return await staffDetailLoader(request, params, context);
  await rescueLegacyDecisionsUrl(request);

  const session = await requireCandidateSession(request);
  // A hosting panel's fetcher read (`_panel=1`) renders none of the shell,
  // so the shell read — and its erased-person/onboarding page gates, which
  // are chrome, not authorization — is skipped and the answer is the
  // shell-less panel shape; every read below stays person-scoped.
  const panelRead = new URL(request.url).searchParams.get("_panel") === "1";
  const shell = panelRead ? null : await loadCandidateShellData(session);
  if (!panelRead) {
    // Repeat candidate-shell gates because this realm branch sits outside its layout.
    if (shell === null) {
      throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
    }
    if (!shell.onboarded) {
      throw redirect(candidateOnboardingLocation(request));
    }
  }
  const { t } = getInstance(context);
  const respond = (view: CandidateDetailView | null) =>
    shell === null
      ? { realm: "candidate" as const, view }
      : {
          realm: "candidate" as const,
          metaTitle:
            view === null ? t("common:notFound.metaTitle") : t("decisions:detail.metaTitle"),
          shell,
          view,
        };
  // Keep an indistinguishable status-404 result inside the candidate shell.
  const notFound = () => data(respond(null), { status: 404 });
  const kindParsed = candidateDecisionKindSchema.safeParse(params.kind);
  if (!kindParsed.success) {
    return notFound();
  }
  const kind = kindParsed.data;

  if (kind === "match") {
    // A match has no seat under Decisions (ADR-0235 §2): the job page is its
    // page. The patrol's seat url keeps this form, so it lands there too.
    const jobId = z.uuid().safeParse(params.ref);
    if (!jobId.success) return notFound();
    throw redirect(`/search/${jobId.data}`);
  }

  if (kind === "frame") {
    // The frame seat: the ref is the AXIS TOKEN, never a row id.
    // An axis hiding nothing folds into the same 404 as a garbage token.
    const axis = JOB_FRAME_AXES.find((candidate) => candidate === params.ref);
    if (axis === undefined) return notFound();
    const seat = await loadOwnFrameConsultationSeat(request, { axis });
    if (seat === null) return notFound();
    const view: CandidateDetailView = { kind: "frame", decision: seat.decision, jobs: seat.jobs };
    return respond(view);
  }

  if (kind === "fact") {
    // The fact seat: the ref is the FACT's identifier (the
    // suggestion's sourceRef), never a row id. A fact that no longer stands
    // and a token no fact spells fold into the same 404.
    const ref = params.ref ?? "";
    if (ref === "" || ref.length > SUGGESTION_SOURCE_REF_MAX_LENGTH) return notFound();
    const seat = await loadOwnFactSeat(request, { ref });
    if (seat === null) return notFound();
    const profile = await loadProfile(session.personId);
    const view: CandidateDetailView = {
      kind: "fact",
      decision: seat.decision,
      sourceNames: seat.sourceNames,
      hasWorkEntry: (profile?.resume.work?.length ?? 0) > 0,
      // The basics ask's primary hand swaps to the draft review while an
      // unresolved imported summary draft stands.
      hasSummaryDraft:
        profile !== null && seat.decision.suggestion.target.sectionId === "basics"
          ? await hasUnresolvedSummaryDraft(session.personId, profile.resume)
          : false,
    };
    return respond(view);
  }

  if (!uuidSchema.safeParse(params.ref).success) {
    return notFound();
  }

  if (kind === "proposal") {
    // The proposal seat: the ref is the COMPANY. A fully answered
    // item still resolves (the answered fold — the card with its answers and
    // no verbs); a company that never proposed is the same 404 as garbage.
    const seat = await loadOwnProposalSeat(request, params.ref);
    if (seat === null) return notFound();
    // The terms row's disclosure line: the same one read the queue
    // pays, for this one company — only while the row still takes an answer.
    const mutualOpens = seat.open
      ? (await loadInterestPreviews(session.personId, [], [params.ref])).mutualOpensByOrganization
      : null;
    const view: CandidateDetailView = {
      kind: "proposal",
      decision: {
        kind: "proposal",
        ref: params.ref,
        // Open: the oldest open row (the list's value); answered: the arrival
        // the list showed while the item was open.
        waitingSince: seat.waitingSince ?? seat.arrivedAt,
        subject: { companyName: seat.companyName, jobTitle: null },
        terms: seat.terms,
      },
      open: seat.open,
      mutualOpensName: mutualOpens?.[params.ref] ?? false,
    };
    return respond(view);
  }

  if (kind === "agreement") {
    // The agreement seat: the ref is the RECORD. An answered record
    // still resolves (the answered fold — no verbs); another person's record
    // and garbage are the same 404.
    const seat = await loadOwnAgreementSeat(request, params.ref);
    if (seat === null) return notFound();
    const view: CandidateDetailView = {
      kind: "agreement",
      decision: {
        kind: "agreement",
        ref: seat.agreementId,
        waitingSince: seat.recordedAt,
        subject: { companyName: seat.companyName, jobTitle: null },
        threadId: seat.threadId,
      },
      answer: seat.answer,
      answeredAt: seat.answeredAt,
    };
    return respond(view);
  }

  if (kind === "slot") {
    // The ref is the candidacy — the slot decision's one unit. The seat's
    // supply is the LIST's: the same read gives the slots to
    // choose among, the arrival and the company, so the card in the panel
    // and the card in the queue say the same thing; the candidacy detail
    // stays for the fold's material and the job.
    const [detail, seat] = await Promise.all([
      loadApplicationDetail({ personId: session.personId, candidacyId: params.ref }),
      loadOwnSlotSeat(request, params.ref),
    ]);
    // A miss (nonexistent, someone else's, garbage) is one indistinguishable 404.
    if (detail === null) return notFound();
    // Settled slot decisions and terminal candidacies answer the FOLD (R4):
    // the candidacy is readable, so the landing tells the present state
    // instead of redirecting the context away. A candidacy the list does
    // not carry — past slots only, every slot answered — is settled here too.
    // An agreement seat names no job: the title says "agreed terms" and the
    // job card stays empty (ADR-0229).
    const agreedTermsTitle = t("messages:thread.topicAgreedTerms");
    if (seat === null || !isActiveCandidacyState(detail.state)) {
      return respond(candidacyFoldView("slot", detail, agreedTermsTitle));
    }
    const [availability, job] = await Promise.all([
      loadAvailabilityForDetail(session.personId),
      detail.jobId === null ? null : loadDecisionJobFacts(request, detail.jobId),
    ]);
    const view: CandidateDetailView = {
      kind: "slot",
      decision: {
        kind: "slot",
        ref: params.ref,
        waitingSince: seat.waitingSince,
        subject: { companyName: seat.companyName, jobTitle: detail.jobTitle },
        agreementId: seat.agreementId,
        slots: seat.slots,
      },
      jobTitle: detail.jobTitle ?? agreedTermsTitle,
      job,
      jobId: detail.jobId,
      availabilitySlots: availability.slots,
      timeZone: availability.timeZone,
      leadTime: availability.leadTime,
    };
    return respond(view);
  }

  if (kind === "continue") {
    const decision = await loadOwnContinueDecision(request, { candidacyId: params.ref });
    // An answered/terminal continue seat answers the FOLD (R4) while the
    // candidacy stays readable; absence stays 404. An agreement seat names
    // no job: the title says "agreed terms" and the job card stays empty
    // (ADR-0229).
    if (decision === null) {
      const detail = await loadApplicationDetail({
        personId: session.personId,
        candidacyId: params.ref,
      });
      if (detail !== null) {
        return respond(
          candidacyFoldView("continue", detail, t("messages:thread.topicAgreedTerms")),
        );
      }
      return notFound();
    }
    const [profile, job] = await Promise.all([
      loadProfile(session.personId),
      decision.jobId === null ? null : loadDecisionJobFacts(request, decision.jobId),
    ]);
    if (profile === null) return notFound();
    const view: CandidateDetailView = {
      kind: "continue",
      decision,
      job,
      prefs: comparisonPrefsOf(
        await withDesiredOccupationNames(getLocale(context), profile.resume),
      ),
    };
    return respond(view);
  }

  // No other kind has a seat: material cards are self-contained, a match's
  // page is the job page, and the retired meeting decision's seat is gone.
  return notFound();
}

/**
 * The frame seat's own verbs — the ONE kind whose answers post
 * here instead of `/decisions` (its decision is an answer to a derived
 * suggestion, not a queue decide): Decline and BOTH exits write the same
 * `frame_consultation_dismissals` row, so an answered card never re-asks
 * before its cooldown. Exit ① then lands on `/conditions` with the blocking
 * axis in focus; exit ② records the existing interest verb for one job
 * first — the job leaves the count, the axis goes quiet, the queue is the
 * landing.
 */
export async function action({ request, params }: Route.ActionArgs) {
  const refused = () => data({ refused: "invalid_submission" as const }, { status: 400 });
  // Every verb here is a candidate seat's; the staff path takes none (D-126).
  if (isStaffDecisionsRequest(request)) return refused();
  await rescueLegacyDecisionsUrl(request);
  if (params.kind === "fact") return await factSeatAction(request, params.ref ?? "");
  if (params.kind !== "frame") return refused();
  const axis = JOB_FRAME_AXES.find((candidate) => candidate === params.ref);
  if (axis === undefined) return refused();
  const session = await requireCandidateSession(request);
  const form = await request.formData();
  const op = form.get("_action");
  if (op === "frame-dismiss") {
    await dismissOwnFrameConsultation(request, { axis });
    return redirect(CANDIDATE_DECISIONS_HREF);
  }
  if (op === "frame-revisit") {
    await dismissOwnFrameConsultation(request, { axis });
    return redirect(`/conditions?focus=${axis}`);
  }
  if (op === "frame-interest") {
    const jobId = form.get("jobId");
    if (typeof jobId !== "string" || !uuidSchema.safeParse(jobId).success) return refused();
    const result = await expressInterest({
      actorPersonId: session.personId,
      direction: "person_to_job",
      kind: "interested",
      jobId,
    });
    if ("refused" in result) return refused();
    await dismissOwnFrameConsultation(request, { axis });
    return redirect(CANDIDATE_DECISIONS_HREF);
  }
  return refused();
}

/** A "no" or "later" answer as the card's form carries it — the fact named twice (the seat and the field must agree). */
const factAnswerSchema = z.strictObject({
  ruleKey: suggestionRuleKeySchema,
  sourceRef: z.string().min(1).max(SUGGESTION_SOURCE_REF_MAX_LENGTH),
});

/**
 * Adding a fact inline takes one of two free-text destinations
 * and the line, trimmed and bounded; identity always comes from the session.
 */
const factAppendSchema = z.strictObject({
  section: z.enum(["work", "basics"]),
  text: z.string().trim().min(1).max(FACT_TEXT_MAX_CHARS),
});

/**
 * The fact seat's own verbs — the seat is
 * where a request's answers post, from the seat page and from the cards on
 * the home, the queue and the report alike (so the answer never navigates
 * the person away: the response is an ack, and the seat page itself
 * returns to the queue on it). `fact-none` and `fact-later` append the
 * person's answer row through the ONE dismissal writer, with the ruleKey the
 * form carries (never re-derived from the ref's spelling) and the sourceRef
 * pinned to the seat; `fact-append` writes one line through the profile
 * choke, whose save records every fact the line settled as `written` — the seat writes no
 * record of its own. Every invalid request is
 * a zero-write 400.
 */
async function factSeatAction(request: Request, ref: string) {
  const refused = () => data({ refused: "invalid_submission" as const }, { status: 400 });
  if (ref === "" || ref.length > SUGGESTION_SOURCE_REF_MAX_LENGTH) return refused();
  const session = await requireCandidateSession(request);
  const form = await request.formData();
  const op = form.get("_action");
  if (op === "fact-none" || op === "fact-later") {
    const parsed = factAnswerSchema.safeParse({
      ruleKey: form.get("ruleKey"),
      sourceRef: form.get("sourceRef"),
    });
    if (!parsed.success || parsed.data.sourceRef !== ref) return refused();
    await recordSuggestionDismissal({
      personId: session.personId,
      ruleKey: parsed.data.ruleKey,
      sourceRef: parsed.data.sourceRef,
      kind: op === "fact-none" ? "none" : "later",
    });
    return { ok: true as const };
  }
  if (op === "fact-append") {
    const parsed = factAppendSchema.safeParse({
      section: form.get("section"),
      text: form.get("text"),
    });
    if (!parsed.success) return refused();
    const result = await appendProfileFact(session.personId, {
      section: parsed.data.section,
      text: parsed.data.text,
    });
    if ("refused" in result) {
      // A double conflict is concurrency loss and remains retryable with 409;
      // every other refusal is a zero-write invalid submission.
      if (result.refused === "conflict") {
        return data({ refused: "conflict" as const }, { status: 409 });
      }
      return refused();
    }
    if ("signedOut" in result) return refused();
    // The line landed through the profile save's one path, which records the
    // settled fact as written itself — nothing more to write here.
    return { ok: true as const };
  }
  return refused();
}

/** The frame seat's decision rail: exit ① and Decline (exit ② rides the evidence rows). */
function FrameDecisionRail({ axis }: { axis: JobFrameAxis }) {
  const { t } = useTranslation("decisions");
  const fetcher = useFetcher();
  return (
    <div className="flex flex-col items-stretch gap-2">
      <fetcher.Form method="post" action={`/decisions/frame/${axis}`}>
        <input type="hidden" name="_action" value="frame-revisit" />
        <Button
          type="submit"
          size="sm"
          intent="human-decision"
          className="w-full"
          data-testid="decision-frame-revisit"
        >
          {t("action.frameRevisit")}
        </Button>
      </fetcher.Form>
      <fetcher.Form method="post" action={`/decisions/frame/${axis}`}>
        <input type="hidden" name="_action" value="frame-dismiss" />
        <Button type="submit" size="sm" className="w-full" data-testid="decision-frame-dismiss">
          {t("action.frameDismiss")}
        </Button>
      </fetcher.Form>
    </div>
  );
}

const KICKER_CLASSES = "m-0 mb-2 text-fg-faint text-sub";

type CandidateDetailData = Extract<Route.ComponentProps["loaderData"], { realm: "candidate" }>;
type StaffDetailData = Extract<Route.ComponentProps["loaderData"], { realm: "staff" }>;

/**
 * The 404 face both arms share; `listHref` is the arm's own list.
 * The one error face: the title in the h1 (never the tab title), the
 * sentence, and the way back to the arm's list.
 */
function DetailNotFound({ message, listHref }: { message: string; listHref: string }) {
  const { t } = useTranslation("decisions");
  return (
    <ErrorFace
      heading={t("detail.notFoundTitle")}
      message={message}
      messageTestId="decision-not-found"
      links={[{ to: listHref, label: t("detail.backToList"), testId: "back-to-decisions" }]}
    />
  );
}

/**
 * The candidate face's Banner for a send cut off before the server's verdict
 * (D-248): the decide and its undo speak for themselves in their error
 * toast, so this carries the remaining hands — the frame rail's revisit and
 * dismiss, the context's interest, the suggestions' fact answers — whose
 * pressed button is the retry. The staff face's hands post to /org/decisions
 * or speak in place, so it draws none.
 */
function CandidateDecisionSendFailed() {
  return useSendFailed(undefined) !== null ? <SendFailedBanner /> : null;
}

function CandidateDecisionDetail({ loaderData }: { loaderData: CandidateDetailData }) {
  const { t, i18n } = useTranslation("decisions");
  const navigate = useNavigate();
  const decide = useDecideSubmission({
    onOk: () => navigate(CANDIDATE_DECISIONS_HREF),
  });
  const hint = useDismissedHint(DECIDE_HINT_STORAGE_KEY);
  // The proposal seat's answer on THIS visit (D-059): the seat re-reads
  // nothing on its own submission (`shouldRevalidate`), so the answered fold
  // — the terms row's one sentence with the chat door, or the pass line —
  // comes from the ack, the way the queue's hosts keep it
  // (`useSettledProposals`). Held with its company so another company's seat
  // under the same route component starts unanswered, and drawn only over the
  // ROW it answered: a read that carries the answered item wins, and so does
  // a read that carries the company's next proposal after a pass (the canon
  // allows one) — its fresh row takes the hands back.
  const [settledProposal, setSettledProposal] = useState<{
    ref: string;
    decision: CandidateProposalDecision;
  } | null>(null);
  const view = loaderData.view;
  const settled =
    view?.kind === "proposal" &&
    view.open &&
    settledProposal?.ref === view.decision.ref &&
    settledProposal.decision.terms.agreementId === view.decision.terms.agreementId
      ? settledProposal.decision
      : null;
  if (view === null) {
    // Render the loader's indistinguishable status-404 result inside the shell.
    return <DetailNotFound message={t("detail.notFound")} listHref={CANDIDATE_DECISIONS_HREF} />;
  }
  if (view.kind === "fold") {
    // A settled ref's landing: the fold, with the standalone frame's own
    // breadcrumb — no decision card, no actions.
    return (
      <main className="mx-auto w-full max-w-shell p-6">
        <div className="mx-auto w-full max-w-shell space-y-5">
          <PageHeader
            breadcrumbs={[
              { label: t("title"), href: CANDIDATE_DECISIONS_HREF, testId: "back-to-decisions" },
            ]}
            title={
              <span data-testid="decision-detail-title">
                {view.fold.title ?? t("detail.heading")}
              </span>
            }
            description={view.fold.subtitle ?? undefined}
          />
          <DecisionFold view={view.fold} logHref={candidateDecisionsHref({ tab: "log" })} />
        </div>
      </main>
    );
  }
  const kindLabel = decisionChipLabel(t, view.decision);
  const companyName =
    view.kind === "slot"
      ? (view.jobTitle ?? t("detail.jobGone"))
      : view.kind === "frame"
        ? comparisonItemLabels(t)[view.decision.ref]
        : view.kind === "fact"
          ? suggestionTitle(t, view.decision.suggestion, view.sourceNames)
          : view.decision.subject.companyName;

  // The consequence copy by kind — enumerated so the extractor sees every key.
  const hintText = {
    proposal: t("detail.hintProposal"),
    agreement: t("detail.hintAgreement"),
    slot: t("detail.hintSlot"),
    continue: t("detail.hintContinue"),
    frame: t("detail.hintFrame"),
    fact: t("detail.hintFact"),
  }[view.kind];

  const decisionRail = (
    <>
      <p className={KICKER_CLASSES}>{t("detail.decisionHeading")}</p>
      {view.kind === "frame" ? (
        // The frame seat's answers are the exits + Decline, posted to this
        // route's own action — never a queue decide.
        <FrameDecisionRail axis={view.decision.ref} />
      ) : view.kind === "proposal" ? (
        // The proposal's answer rides the card's terms row (the pair of
        // verbs); the rail says only whether it is still waiting.
        <p className="m-0 text-fg-muted text-meta" data-testid="decision-proposal-rail">
          {view.open && settled === null ? t("detail.proposalOpen") : t("card.proposalAnswered")}
        </p>
      ) : view.kind === "fact" ? (
        // The request's three hands ride the card (the card IS the seat); the rail says how the request is answered.
        <p className="m-0 text-fg-muted text-meta" data-testid="decision-fact-rail">
          {t("detail.factOpen")}
        </p>
      ) : view.kind === "agreement" && view.answer !== null ? (
        // Answered: history's one sentence for a proceed, with the
        // chat's door; an answered status for a decline. No verbs — written once.
        <p className="m-0 space-y-1 text-fg-muted text-meta" data-testid="decision-agreement-rail">
          <span className="block">
            {view.answer === "proceed"
              ? t("fold.agreement.answeredProceed")
              : t("fold.agreement.answeredDecline")}
          </span>
          {view.answer === "proceed" ? (
            <Link
              to={`/conversations/${view.decision.threadId}`}
              className={DETAIL_LINK_CLASSES}
              data-testid="decision-agreement-open-chat"
            >
              {t("card.agreementOpenChat")}
            </Link>
          ) : null}
        </p>
      ) : (
        <DecisionActions
          decision={view.decision as CandidateDecision}
          availabilitySlots={view.kind === "slot" ? view.availabilitySlots : []}
          timeZone={view.kind === "slot" ? view.timeZone : null}
          leadTime={view.kind === "slot" ? view.leadTime : null}
          locale={i18n.language}
          decide={decide}
        />
      )}
      <DecideHint text={hintText} dismissed={hint.dismissed} onDismiss={hint.dismiss} />
    </>
  );

  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell space-y-5">
        <PageHeader
          breadcrumbs={[
            { label: t("title"), href: CANDIDATE_DECISIONS_HREF, testId: "back-to-decisions" },
            { label: kindLabel },
          ]}
          title={
            <span data-testid="decision-detail-title">
              {view.kind === "slot" ? (view.jobTitle ?? kindLabel) : companyName}
            </span>
          }
          description={
            view.kind === "frame"
              ? t("card.frameBrief", {
                  condition: comparisonItemLabels(t)[view.decision.ref],
                  admitted: view.decision.admittedCount,
                })
              : view.kind !== "slot" && view.decision.subject.jobTitle !== null
                ? view.decision.subject.jobTitle
                : view.kind === "continue" && view.decision.agreementId !== null
                  ? // The interview referred to the agreed terms, not a job
                    // (ADR-0229): the word stands where the title would.
                    t("messages:thread.topicAgreedTerms")
                  : undefined
          }
        />
        {/* Evidence stays before the decision pane at every accepted-mock width. */}
        <DecisionFrame
          rail={decisionRail}
          railLabel={t("detail.decisionHeading")}
          railClassName="min-w-0 rounded-card border border-border-soft bg-surface p-5 shadow-card"
          railTestId="decision-zone"
          bodyClassName="space-y-6"
        >
          {view.kind === "agreement" ? <AgreementContextSection view={view} /> : null}
          {view.kind === "frame" ? <FrameContextSection view={view} /> : null}
          {view.kind === "fact" ? (
            // The card IS the seat (D-059, the proposal precedent): the
            // request's title, source line, reason and its three hands, on
            // the decision surface. A recorded "no" or "later" returns
            // to the queue; a written line keeps the settled face here.
            <DecisionCard
              decision={view.decision}
              availabilitySlots={[]}
              timeZone={null}
              leadTime={null}
              factAnswer={{
                sourceNames: view.sourceNames,
                hasWorkEntry: view.hasWorkEntry,
                hasSummaryDraft: view.hasSummaryDraft,
                onAnswered: () => navigate(CANDIDATE_DECISIONS_HREF),
              }}
              detailHref={null}
            />
          ) : null}
          {view.kind === "proposal" ? (
            // The card IS the seat (D-059, D-125): the terms row and the
            // person's answer, on the decision surface. Answered, the seat
            // stays and turns into the answered fold at the press: interested
            // hands the settled item with the ack's chat door; the card's
            // other ok is the terms row's pass (the card draws no other hand
            // for a proposal), settled here as the pass line.
            <DecisionCard
              decision={settled ?? view.decision}
              availabilitySlots={[]}
              timeZone={null}
              leadTime={null}
              detailHref={null}
              mutualOpensName={view.mutualOpensName}
              onDecided={() =>
                setSettledProposal({
                  ref: view.decision.ref,
                  decision: settleProposal(
                    view.decision,
                    { agreementId: view.decision.terms.agreementId },
                    { kind: "passed" },
                  ),
                })
              }
              onProposalSettled={(decision) =>
                setSettledProposal({ ref: view.decision.ref, decision })
              }
            />
          ) : null}
          {/* The frame seat carries a JOB LIST rather than one job, and the
              proposal's terms hold no job, so the job and comparison sections
              do not apply to them. */}
          {view.kind === "frame" ||
          view.kind === "proposal" ||
          view.kind === "agreement" ||
          view.kind === "fact" ? null : (
            <>
              <DecisionJobSection view={view} />
              <DecisionProofSection view={view} />
            </>
          )}
        </DecisionFrame>
        <CandidateDecisionSendFailed />
      </div>
    </main>
  );
}

function StaffDecisionDetail({ loaderData }: { loaderData: StaffDetailData }) {
  const { t } = useTranslation("staffDecisions");
  // The record table speaks the evaluation page's answer grammar.
  const { t: tEval } = useTranslation("evaluationRequests");
  const deviceTimeZone = useDeviceTimeZone();
  const effectiveTimeZone = loaderData.timeZone ?? deviceTimeZone;
  const navigate = useNavigate();
  const decide = useEmployerDecideSubmission({
    onOk: () => navigate(STAFF_DECISIONS_HREF),
  });
  const view = loaderData.view;
  if (view === null) {
    // Render the loader's indistinguishable status-404 result inside the shell.
    return <DetailNotFound message={t("detail.notFound")} listHref={STAFF_DECISIONS_HREF} />;
  }
  if (view.kind === "fold") {
    // A settled ref's landing: the fold, no decision rail, no actions.
    // (`?? null` keeps older wire shapes without the record field rendering.)
    const record = view.record ?? null;
    return (
      <main className="mx-auto w-full max-w-shell p-6">
        <div className="mx-auto w-full max-w-shell space-y-5">
          <PageHeader
            breadcrumbs={[
              { label: t("title"), href: STAFF_DECISIONS_HREF, testId: "back-to-decisions" },
              {
                label:
                  employerDecisionKindLabels(t)[view.fold.decisionKind as EmployerDecision["kind"]],
              },
            ]}
            title={
              <span data-testid="decision-detail-title">
                {view.fold.title ?? t("detail.heading")}
              </span>
            }
            description={view.fold.subtitle ?? undefined}
          />
          <DecisionFold
            view={view.fold}
            // No history door for the evaluator (D-191); the room door stays.
            logHref={loaderData.isEvaluator ? null : undefined}
          />
          {record !== null ? (
            // What the doc-stage decision recorded: the answered
            // questions only — the ledger stores no blank entries — plus the
            // notes, and the same privacy line the judgment card carries.
            <section
              className="rounded-card border border-border-soft bg-surface p-5 shadow-card"
              data-testid="doc-decision-record"
            >
              <p className={KICKER_CLASSES}>{t("detail.docRecordKicker")}</p>
              {/* The stage kicker: WHICH decision recorded this —
                  the doc screening or the post-interview verdict. */}
              <p
                className="m-0 mb-2 font-semibold text-fg text-meta"
                data-testid="decision-record-stage"
              >
                {record.stage === "interview"
                  ? t("detail.recordStageInterview")
                  : t("detail.recordStageDoc")}
              </p>
              <table className="w-full border-collapse text-meta">
                <tbody>
                  {record.aspectAnswers.map((entry) => (
                    <tr key={entry.aspect} className="border-border-soft border-t first:border-t-0">
                      <th
                        scope="row"
                        className="w-2/5 py-1.5 pr-3 text-left align-top font-normal text-fg-muted"
                      >
                        {entry.aspect}
                      </th>
                      <td className="py-1.5 align-top text-fg">
                        {entry.type === "multi"
                          ? entry.answer.join(tEval("detail.answerSeparator"))
                          : entry.answer}
                      </td>
                    </tr>
                  ))}
                  {record.decidingNote !== null ? (
                    <tr className="border-border-soft border-t first:border-t-0">
                      <th
                        scope="row"
                        className="w-2/5 py-1.5 pr-3 text-left align-top font-normal text-fg-muted"
                      >
                        {t("detail.decidingNoteLabel")}
                      </th>
                      <td className="whitespace-pre-wrap py-1.5 align-top text-fg">
                        {record.decidingNote}
                      </td>
                    </tr>
                  ) : null}
                  {record.handoffNote !== null ? (
                    <tr className="border-border-soft border-t first:border-t-0">
                      <th
                        scope="row"
                        className="w-2/5 py-1.5 pr-3 text-left align-top font-normal text-fg-muted"
                      >
                        {t("detail.handoffNoteLabel")}
                      </th>
                      <td className="whitespace-pre-wrap py-1.5 align-top text-fg">
                        {record.handoffNote}
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
              <p
                className="m-0 mt-3 text-fg-faint text-sub"
                data-testid="doc-judgment-privacy-note"
              >
                {t("detail.recordPrivacyNote")}
              </p>
            </section>
          ) : null}
        </div>
      </main>
    );
  }
  const decision = view.decision;
  const kindLabel = employerDecisionKindLabels(t)[decision.kind];
  const notMine = !loaderData.isAddressee;

  const header = (
    <PageHeader
      breadcrumbs={[
        { label: t("title"), href: STAFF_DECISIONS_HREF, testId: "back-to-decisions" },
        { label: kindLabel },
      ]}
      title={
        <span data-testid="decision-detail-title">
          {decision.subject.candidateName ?? decision.subject.jobTitle ?? kindLabel}
        </span>
      }
      description={
        decision.subject.candidateName !== null && decision.subject.jobTitle !== null
          ? decision.subject.jobTitle
          : undefined
      }
    />
  );

  // Non-addressees receive neutral assignment information and no enabled actions.
  const notMineBanner = notMine ? <StaffNotMineBanner decision={decision} /> : null;

  if (view.kind === "reply") {
    // The reply decides inline on its card — the same card the
    // queue and the panel render, with the thread page as its open link.
    return (
      <main className="mx-auto w-full max-w-shell p-6">
        <div className="mx-auto w-full max-w-shell space-y-5">
          {header}
          {notMineBanner}
          <EmployerDecisionCard
            decision={decision}
            disabled={notMine}
            timeZone={effectiveTimeZone}
            onDecided={() => navigate(STAFF_DECISIONS_HREF)}
          />
        </div>
      </main>
    );
  }
  if (view.kind === "evaluate") {
    // Evaluation stays in its dedicated workspace.
    return (
      <main className="mx-auto w-full max-w-shell p-6">
        <div className="mx-auto w-full max-w-shell space-y-5">
          {header}
          {notMineBanner}
          <StaffDecisionDoor decision={decision} disabled={notMine} />
        </div>
      </main>
    );
  }

  // Older wire shapes without the interview material degrade to the generic
  // frame below rather than crashing (`?? null`, the fold-record precedent).
  const interview = view.kind === "advance" ? (view.interview ?? null) : null;
  if (view.kind === "advance" && (view.decision.doneSlot ?? null) !== null && interview !== null) {
    // A completed slot determines whether the interview happened. The candidacy state
    // alone cannot tell. Keep the judgment first on narrow screens and leave the offer
    // action separate.
    const offerLabel = candidacyStateLabel(t, "offered");
    return (
      <main className="mx-auto w-full max-w-shell p-6">
        <div className="mx-auto w-full max-w-shell space-y-5">
          {header}
          {notMineBanner}
          <div
            className="grid grid-cols-1 items-start gap-6 min-[981px]:grid-cols-(--decision-doc-cols)"
            style={{ "--decision-doc-cols": "minmax(0,1fr) 360px" } as CSSProperties}
            data-testid="interview-decision-frame"
          >
            <div className="min-w-0 space-y-4">
              <InterviewJudgmentCard decision={view.decision} decide={decide} disabled={notMine} />
              {/* Moving to the offer stage never submits the
                  deciding factor (OQ1). */}
              <div
                className="flex flex-wrap items-center gap-2"
                data-testid="interview-offer-block"
              >
                <Button
                  size="sm"
                  disabled={notMine}
                  data-testid="decision-advance-offer"
                  onClick={() =>
                    decide(
                      { kind: "advance", candidacyId: view.decision.ref, to: "offered" },
                      {
                        decidedLabel: t("decided.advance", { state: offerLabel }),
                        entersLog: EMPLOYER_ANSWER_ENTERS_LOG.advance,
                      },
                    )
                  }
                >
                  {t("action.advanceToOffer")}
                </Button>
              </div>
            </div>
            <aside
              aria-label={t("detail.advanceContext")}
              className="min-w-0 space-y-6"
              data-testid="interview-decision-evidence"
            >
              <AdvanceContext
                decision={view.decision}
                transitions={view.transitions}
                verdict={view.verdict}
                fit={view.fit}
                conditions={view.conditions}
                timeZone={effectiveTimeZone}
              />
              <DocMemoSection record={interview.docRecord} />
              <InterviewEvaluationsSection view={interview} />
            </aside>
          </div>
        </div>
      </main>
    );
  }

  const isDocumentStageDecision =
    view.kind === "advance" &&
    view.decision.state === "applied" &&
    (view.decision.doneSlot ?? null) === null;
  if (isDocumentStageDecision) {
    // Only document review uses the evaluation layout. Place the judgment before the
    // supporting evidence on narrow screens.
    return (
      <main className="mx-auto w-full max-w-shell p-6">
        <div className="mx-auto w-full max-w-shell space-y-5">
          {header}
          {notMineBanner}
          <div
            className="grid grid-cols-1 items-start gap-6 min-[981px]:grid-cols-(--decision-doc-cols)"
            style={{ "--decision-doc-cols": "minmax(0,1fr) 360px" } as CSSProperties}
            data-testid="doc-decision-frame"
          >
            <div className="min-w-0">
              <DocJudgmentCard
                decision={view.decision}
                aspects={view.docAspects}
                disabled={notMine}
                advanceNote={t("detail.advanceNote")}
                onDecided={() => navigate(STAFF_DECISIONS_HREF)}
              />
            </div>
            <aside
              aria-label={t("detail.advanceContext")}
              className="min-w-0"
              data-testid="doc-decision-evidence"
            >
              <AdvanceContext
                decision={view.decision}
                transitions={view.transitions}
                verdict={view.verdict}
                fit={view.fit}
                conditions={view.conditions}
                timeZone={effectiveTimeZone}
              />
            </aside>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell space-y-5">
        {header}
        {notMineBanner}
        {/* The action rail leads on narrow screens and returns to the right on desktop. */}
        <DecisionFrame
          railLabel={t("detail.decisionHeading")}
          railClassName="min-w-0 rounded-card border border-border-soft bg-surface p-5 shadow-card"
          railTestId="decision-zone"
          bodyClassName="space-y-6"
          rail={
            <>
              <p className={KICKER_CLASSES}>{t("detail.decisionHeading")}</p>
              <EmployerDecisionActions
                decision={decision}
                decide={decide}
                disabled={notMine}
                timeZone={effectiveTimeZone}
              />
              {view.kind === "schedule" ? (
                <p
                  className="m-0 mt-3 text-fg-faint text-sub"
                  data-testid="schedule-availability-note"
                >
                  {t("detail.scheduleNote")}
                </p>
              ) : null}
              {view.kind === "advance" ? (
                // Show the consequence of rejection even to a non-addressee viewer.
                <p
                  className="m-0 mt-3 text-fg-faint text-sub"
                  data-testid="advance-consequence-note"
                >
                  {t("detail.advanceNote")}
                </p>
              ) : null}
            </>
          }
        >
          {view.kind === "advance" ? (
            <AdvanceContext
              decision={view.decision}
              transitions={view.transitions}
              verdict={view.verdict}
              fit={view.fit}
              conditions={view.conditions}
              timeZone={effectiveTimeZone}
            />
          ) : null}
          {view.kind === "schedule" ? <ScheduleContext decision={view.decision} /> : null}
        </DecisionFrame>
      </div>
    </main>
  );
}

export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}

/**
 * A hosting panel's read cut off before the server's answer stays in the open
 * panel (D-295). Only that read is guarded: moving to this page, and the
 * page's own re-reads, fail into the boundary as before.
 */
export async function clientLoader({ request, serverLoader }: Route.ClientLoaderArgs) {
  return isPanelRead(request) ? guardRead(serverLoader) : serverLoader();
}

export default function DecisionDetailPage({ loaderData: routeData }: Route.ComponentProps) {
  const loaderData = pageLoaderData(routeData);
  if (loaderData.realm === "staff") {
    if (!("shell" in loaderData)) {
      // The panel shape is fetcher wire, not a page; a hand-typed `_panel=1`
      // document request lands on the bare detail without shell chrome.
      return <StaffDecisionDetail loaderData={loaderData} />;
    }
    return (
      <AppShell identity={{ realm: "staff", ...loaderData.shell }}>
        <StaffDecisionDetail loaderData={loaderData} />
      </AppShell>
    );
  }
  if (!("shell" in loaderData)) {
    // The panel shape is fetcher wire, not a page; a hand-typed `_panel=1`
    // document request lands on the bare detail without shell chrome.
    return <CandidateDecisionDetail loaderData={loaderData} />;
  }
  return (
    <AppShell
      identity={{
        realm: "candidate",
        name: loaderData.shell?.name ?? null,
        email: loaderData.shell?.email ?? null,
        // The loader redirects incomplete onboarding before rendering.
        onboarded: loaderData.shell?.onboarded ?? true,
        avatarUrl: loaderData.shell?.avatarUrl ?? null,
      }}
    >
      <CandidateDecisionDetail loaderData={loaderData} />
    </AppShell>
  );
}
