import { loadInterestPreviews } from "../interest-preview.server";
import { InterestDetails, InterestSummary } from "../components/interest-preview";
import { PublicJobArrival } from "../components/public-job-return";
import {
  assessJobAgainstFrame,
  frameFromProfile,
  INTEREST_NOTE_MAX_LENGTH,
  type JobFrame,
  type JobFrameAssessment,
  type MatchFitByAxis,
  publicJobPostingView,
  UUID_PATTERN,
} from "@matchwire/schema";
import {
  passMatchCard,
  getDb,
  getPersonToken,
  getRequisitionState,
  InterestRefusedError,
  jobCounterpartOrganizationId,
  undoMatchCardAnswer,
  withdrawInterest,
} from "@matchwire/db";
import type { TFunction } from "i18next";
import { type FormEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { data, Form, Link } from "react-router";
import { loadOwnCandidacyForJob } from "../applications.server";
import {
  CandidateMatchPanelBody,
  type CandidateMatchPanelView,
} from "../components/candidate-decision-panel-host";
import { DecisionFrame } from "../components/decision-frame";
import { interestVerbLabel, refusalLabel } from "../components/intent-labels";
import { JobPostingBody } from "../components/job-posting-body";
import { remoteWorkOptions, salaryLabel } from "../components/job-labels";
import { jobLocationsLabel, locationPreferenceLabel } from "../components/location-labels";
import { MatchList, type MatchListRow } from "../components/match-list";
import { MatchProposalChip } from "../components/decision-card";
import { MatchNoteBox } from "../components/match-note-box";
import { PublicJobFaceCard } from "../components/public-job-face-card";
import { publicJobFactChips } from "../components/public-job-posting-view";
import { salaryAmountLabel } from "../components/salary-labels";
import { Banner } from "../components/ui/banner";
import { Button, ButtonLink } from "../components/ui/button";
import { Chip } from "../components/ui/chip";
import { cn, FOCUS_RING } from "../components/ui/cn";
import { officeFrequencyRangeLabel } from "../components/ui/office-frequency-range";
import { PageHeader } from "../components/ui/page-header";
import { StateChip } from "../components/ui/state-chip";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { StarMark } from "../components/ui/star-mark";
import { redraftMatchNote } from "../decisions.server";
import { loadEngagementTimeline } from "../engagements.server";
import { getInstance, getLocale } from "../i18n/i18next.server";
import { expressInterest } from "../intent.server";
import { isNewMatchingPaused } from "../matching-pause.server";
import { handleRewriteField } from "../rewrite-action.server";
import { jobViewContext } from "../lib/job-view-context";
import {
  INTEREST_KINDS,
  type SearchJobSaveData as SaveData,
  searchJobToast,
} from "../lib/search-job-toast";
import {
  guardRead,
  guardTransport,
  pageLoaderData,
  type ReadFailed,
  type TransportFailed,
} from "../lib/transport-failure";
import { useInPageSave, usePressedHand } from "../lib/use-in-page-save";
import { useSendFailed } from "../lib/use-send-failed";
import { type CandidatePostingView, loadCandidatePostingView } from "../search.server";
import { requireCandidateSession } from "../session.server";
import { isPanelRead } from "../components/panel-params";
import type { Route } from "./+types/search-job";

export function meta({ loaderData }: Route.MetaArgs) {
  // The panel arm is fetcher wire and names no document.
  return [
    {
      title:
        loaderData !== undefined && "metaTitle" in loaderData ? loaderData.metaTitle : "matchwire",
    },
  ];
}

/**
 * The shared full-posting surface uses a 2fr body and 1fr action rail.
 * `from` rides the same-company posting links; its validated `backHref` is
 * kept but this page draws no way back (D-093). The rail presents candidacy
 * state, interest actions, and a conditions comparison; the body presents
 * the full statutory posting. Nonexistent, cross-organization, and unpublished ids
 * produce the same not-found; this route logs NO impression (deliberate
 * navigation, not ranked exposure).
 *
 * Under the `_panel=1` read marker the loader is the match card's panel
 * read (the list-over-panel's R3: the existing detail loader is the single
 * origin, no panel-only route). The same reads in the same order decide
 * the same three arms — not-found, the stopped face, the posting — and the
 * answer is `{ realm, view }`: the body's material alone (the public
 * projection, ADR-0082), the face without its hand, or `view: null`
 * RETURNED with status 404 (a thrown 404 would break the hosting page out
 * from under the walk). The rail's reads (candidacy, thread, identity) are
 * skipped: the panel carries no hands.
 */
export async function loader({ request, params, context: routerContext }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(routerContext);
  const panelRead = new URL(request.url).searchParams.get("_panel") === "1";
  const panelAnswer = (view: CandidateMatchPanelView | null) => ({
    realm: "candidate" as const,
    view,
  });
  // The posting's own employer is the counterpart every pair-anchored read
  // below is about — never a session anchor, which would point at
  // whichever company the person last talked to.
  const counterpartOrganizationId = await jobCounterpartOrganizationId(getDb(), params.jobId);
  if (counterpartOrganizationId === null) {
    if (panelRead) return data(panelAnswer(null), { status: 404 });
    throw data(t("search:job.notFound"), { status: 404 });
  }
  const context = { organizationId: counterpartOrganizationId };
  const view = await loadCandidatePostingView(context, {
    personId: session.personId,
    jobId: params.jobId,
    locale: getLocale(routerContext),
  });
  if (view === null) {
    if (panelRead) return data(panelAnswer(null), { status: 404 });
    throw data(t("search:job.notFound"), { status: 404 });
  }
  // The seat's current state (ADR-0234): a recruitment that ended or is on
  // hold shows two lines with one link to find other jobs
  // — no posting body, no interest card, no other jobs. Read after the
  // posting so an unpublished job stays the 404 above (no existence oracle
  // for drafts); `open` and the missing seat row draw the posting.
  const seat = await getRequisitionState(getDb(), context, params.jobId);
  // An open seat whose organization is not taking new relationships now
  // (ADR-0133) wears the SAME paused face the seat on hold wears — read after
  // the seat so a stopped recruitment keeps its own face, and nothing about
  // the organization's state reaches the person; the anonymous public page
  // is untouched by design.
  const face =
    seat !== "open"
      ? seat === "on_hold"
        ? ("paused" as const)
        : ("closed" as const)
      : (await isNewMatchingPaused(counterpartOrganizationId))
        ? ("paused" as const)
        : null;
  if (face !== null) {
    if (panelRead) {
      return panelAnswer({
        kind: "match-face",
        face,
        title: view.posting.title,
        organizationName: view.posting.hiringOrganization.name,
      });
    }
    return {
      jobId: view.jobId,
      face,
      metaTitle: t("search:job.metaTitle", { title: view.posting.title }),
      title: view.posting.title,
      organizationName: view.posting.hiringOrganization.name,
    };
  }
  if (panelRead) {
    return panelAnswer({
      kind: "match",
      jobId: view.jobId,
      title: view.posting.title,
      organizationName: view.posting.hiringOrganization.name,
      posting: publicJobPostingView(view.posting),
      companyIntro: view.companyIntro,
      materialRequirements: view.posting.materialRequirements,
      otherJobs: view.otherJobs,
    });
  }
  // The viewer's own candidacy drives the rail's in-progress branch. The
  // page reads nothing of the nightly assessment (D-134 (4)): the person
  // decides from the company's words, the comparison and their own note.
  const candidacy = await loadOwnCandidacyForJob({
    personId: session.personId,
    jobId: params.jobId,
  });
  // Resolve the pair's conversation from the engagement timeline instead of
  // maintaining another person-job ledger. Thread presence alone opens the
  // door (ADR-0142: a mutual pair's auto-opened conversation exists with no
  // candidacy); an untriaged scout stays off-ledger (timeline null) and
  // deliberately door-less — its home is the decision queue.
  const timeline = await loadEngagementTimeline({
    personId: session.personId,
    jobId: params.jobId,
  });
  const threadId = timeline?.threadId ?? null;
  const { interestPreviews } = await loadInterestPreviews(
    session.personId,
    view.mine.strong === "interested" ? [] : [counterpartOrganizationId],
  );
  return {
    metaTitle: t("search:job.metaTitle", { title: view.posting.title }),
    ...view,
    candidacy,
    threadId,
    interestPreview: interestPreviews?.[counterpartOrganizationId],
    from: jobViewContext(new URL(request.url)),
  };
}

/**
 * UI exposes private weak save/dismiss gestures (the star), the strong
 * interested verb — with the note to the company (ADR-0235 §2) — and
 * `withdrawn` for the no-JS leg; `not_interested` remains in the contract and
 * MCP but not this UI: no reader consumes it and ADR-0084 keeps negatives
 * from counterparts. Beside the interest verbs stand the match card's own
 * arms while the job stands as a card: the pass and the two undos (the
 * interest's reopens the card after appending `withdrawn`, the pass's only
 * reopens). The note box's one pill posts `redraft` while the box is empty
 * (create a draft, with or without a card) and `rewrite-field` otherwise (polish the note).
 */
// `INTEREST_KINDS` and the action's response shapes (`SaveData`) live with
// the completion toast's mapper in `lib/search-job-toast.ts`, so the mapper
// is a pure function a test can pin without the page.

export async function action({ request, params, context: routerContext }: Route.ActionArgs) {
  const { t } = getInstance(routerContext);
  const session = await requireCandidateSession(request);
  // Same posture as the loader: a malformed id must not surface as a
  // Postgres uuid-cast error (or a Zod 500) — it is a not-found.
  if (!UUID_PATTERN.test(params.jobId)) {
    throw data(t("search:job.notFound"), { status: 404 });
  }
  const form = await request.formData();
  const verb = form.get("_action");
  const db = getDb();
  if (verb === "rewrite-field") {
    // Rewrite the note through the profile handler with the candidate's rate limit.
    return handleRewriteField(form, { rateLimitKey: `candidate:${session.personId}`, t });
  }
  if (verb === "redraft") {
    // The job page is the one entrance that opens the outreach scene: with no standing card the
    // draft is written under the
    // person's instructions for initiating contact and kept for this
    // (person, job). The box's one pill posts this verb while the box is
    // empty (create a draft, D-115).
    const result = await redraftMatchNote(session, { jobId: params.jobId, outreach: true });
    if ("refused" in result) {
      // `no_open_card` cannot come back from an outreach call; a face without
      // the box (unpublished, seat closed, interest standing) is a forged
      // post — the generic refusal, never a sentence about a card.
      return result.refused === "rate_limited"
        ? data({ error: t("rewrite:rateLimited") }, { status: 429 })
        : data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    return { ok: true as const, draft: result.draft };
  }
  if (verb === "pass-match") {
    // All pass actions use this handler. With no proposal on the
    // pair it is the card's own answer and nothing else — no interest row,
    // no history, nothing reaching the company (D-059); on an open proposal
    // it is also the person's pass on that proposal.
    const passed = await passMatchCard(db, { personId: session.personId, jobId: params.jobId });
    if (passed === null) {
      return data({ error: t("decisions:refusal.no_open_card") }, { status: 400 });
    }
    return { ok: true as const, verb: "passed" as const, final: passed.proposalPassed };
  }
  if (verb === "undo-pass" || verb === "undo-interest") {
    // Both the toast's Undo button and the permanent action to withdraw
    // interest call `withdrawInterest`, the
    // one entrance the candidate's `withdrawn` takes on every face (MCP's
    // `express_interest(withdrawn)` rides the same one): forked inside the
    // pair's locks, it appends `withdrawn` and reopens the card the interest
    // folded, and never reopens a pass the person later overrode from this
    // page. The pass's undo (`undoMatchCardAnswer(expect: "passed")`) only
    // reopens, and has nothing to reopen when the last answer is not a pass.
    // A mutual pair refuses on EITHER road — the core's `already_mutual`
    // gate: mutual interest is a fixed fact.
    const actorToken = await getPersonToken(db, session.personId);
    if (actorToken === null) {
      return data({ error: refusalLabel(t, "person_not_found") }, { status: 400 });
    }
    try {
      if (verb === "undo-interest") {
        await withdrawInterest(db, { actorToken, jobId: params.jobId });
        return { ok: true as const, verb: "withdrawn" as const };
      }
      const undone = await undoMatchCardAnswer(db, {
        actorToken,
        jobId: params.jobId,
        expect: "passed",
      });
      if (undone === null) {
        return data({ error: t("decisions:refusal.no_open_card") }, { status: 400 });
      }
      return { ok: true as const, verb: "reopened" as const };
    } catch (error) {
      if (error instanceof InterestRefusedError) {
        return data({ error: refusalLabel(t, error.reason) }, { status: 400 });
      }
      throw error;
    }
  }
  // The accepted set is closed to the interest verbs: every other `_action`
  // — the retired apply / apply-draft / withdraw included — is a typed 400
  // that writes nothing. The candidate's move on a posting is interest; a
  // candidacy opens on the employer's first interview-slot proposal (product
  // canon §3, §8).
  const kind = form.get("kind");
  const isOutsideAcceptedSet =
    verb !== "record-interest" ||
    typeof kind !== "string" ||
    !INTEREST_KINDS.includes(kind as (typeof INTEREST_KINDS)[number]);
  if (isOutsideAcceptedSet) {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  // The note rides the interested verb alone (the choke refuses it elsewhere);
  // a blank box sends none, and a box past the ceiling is a forged post.
  const rawNote = form.get("note");
  const note =
    kind === "interested" && typeof rawNote === "string" && rawNote.trim() !== ""
      ? rawNote.trim()
      : undefined;
  if (note !== undefined && note.length > INTEREST_NOTE_MAX_LENGTH) {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  const result = await expressInterest({
    actorPersonId: session.personId,
    direction: "person_to_job",
    kind: kind as (typeof INTEREST_KINDS)[number],
    jobId: params.jobId,
    ...(note !== undefined && { note }),
  });
  if ("refused" in result) {
    return data({ error: refusalLabel(t, result.refused) }, { status: 400 });
  }
  return {
    ok: true as const,
    verb: kind as (typeof INTEREST_KINDS)[number],
    ...(kind === "interested" && { mutual: result.mutual }),
  };
}

const SUBTLE_LINK_CLASSES = cn(
  "inline-flex min-h-11 w-full items-center justify-center rounded-input border border-border bg-surface px-4 py-1.5 text-(length:--font-size-action) text-fg no-underline hover:bg-ink-tint",
  FOCUS_RING,
);
const ACTION_BUTTON_CLASSES = "min-h-11 w-full text-(length:--font-size-action)";
const CARD_CLASSES = "rounded-card border border-border-soft bg-surface p-5 shadow-card";
const KICKER_CLASSES = "m-0 mb-1.5 text-fg-faint text-sub";
const NOTE_CLASSES = "text-fg-faint text-sub";

const VERDICT_TONE = {
  no_condition: "neutral",
  inside: "within",
  inside_remote: "within",
  match: "within",
  outside: "outside",
  unknown: "neutral",
  undisclosed: "neutral",
} as const;

/**
 * Match verdicts come from `assessJobAgainstFrame`, the same frame predicate
 * used by counts. This builder only formats their display columns. Its keys
 * carry the namespace because `t` arrives as a parameter: static extraction
 * cannot see which hook it came from (`docs/i18n.md`).
 */
function buildMatchRows(
  t: TFunction,
  locale: string,
  frameProfile: CandidatePostingView["frameProfile"],
  frame: JobFrame,
  posting: CandidatePostingView["posting"],
  assessment: JobFrameAssessment,
  fit: MatchFitByAxis | null,
): MatchListRow[] {
  const verdictLabels: Record<string, string> = {
    no_condition: t("search:job.verdict.noCondition"),
    inside: t("search:job.verdict.inside"),
    inside_remote: t("search:job.verdict.insideRemote"),
    match: t("search:job.verdict.match"),
    outside: t("search:job.verdict.outside"),
    unknown: t("search:job.verdict.unknown"),
    undisclosed: t("search:job.match.undisclosed"),
  };
  const itemLabels = {
    occupation: t("search:job.matchItem.occupation"),
    location: t("search:job.matchItem.location"),
    salary: t("search:job.matchItem.salary"),
    workstyle: t("search:job.matchItem.workstyle"),
  } as const;
  const mineLabel = t("search:job.matchHeader.mine");
  const theirsLabel = t("search:job.matchHeader.theirs");
  const sep = t("search:job.match.listSeparator");
  // The four axes use the match card's chips: match, close, outside
  // from the same derivation the card reads; an axis the posting leaves
  // undisclosed (fit none) keeps today's word.
  const fitLabels = {
    fit: t("decisions:match.fitFit"),
    near: t("decisions:match.fitNear"),
    out: t("decisions:match.fitOut"),
  } as const;
  const row = (
    key: keyof typeof itemLabels,
    mine: string,
    theirs: string,
    verdict: string,
  ): MatchListRow => {
    const chip = fit?.[key];
    return {
      key,
      item: itemLabels[key],
      verdict:
        chip !== undefined && chip !== "none"
          ? fitLabels[chip]
          : (verdictLabels[verdict] ?? verdict),
      tone: VERDICT_TONE[verdict as keyof typeof VERDICT_TONE] ?? "neutral",
      ...(chip !== undefined && chip !== "none" && { chip }),
      sides: [
        { label: mineLabel, value: mine },
        { label: theirsLabel, value: theirs },
      ],
    };
  };

  // Occupation compares the person's desired occupations with the job's, by number.
  const desiredOccupations = frameProfile.desiredOccupations ?? [];
  const occupationMine =
    desiredOccupations.length === 0
      ? t("search:job.match.occupationAny")
      : desiredOccupations.map((entry) => entry.name).join(sep);
  const jobOccupations = posting.occupations ?? [];
  const occupationTheirs =
    jobOccupations.length === 0
      ? posting.title
      : jobOccupations.map((entry) => entry.name).join(sep);

  // Location compares desired entries with the posting's read-through list and remote marker.
  const locationMine =
    frame.locations.length === 0
      ? t("search:job.match.noPreference")
      : frame.locations.map((entry) => locationPreferenceLabel(t, locale, entry)).join(sep);
  const postingLocations = jobLocationsLabel(t, locale, posting);
  const locationUndisclosed =
    posting.jobLocation === undefined && (posting.jobLocations?.length ?? 0) === 0;
  const locationTheirs =
    (postingLocations ?? t("search:job.match.undisclosed")) +
    (posting.remote === "full" ? t("search:job.match.fullRemoteSuffix") : "");

  // Salary compares only the posting currency and never converts currencies.
  const floor = (currency: string, min: number): string =>
    t("search:job.match.salaryFloor", { amount: salaryAmountLabel(t, locale, currency, min) });
  const postingCurrency = posting.baseSalary?.currency;
  const matchedRow =
    postingCurrency === undefined
      ? undefined
      : frame.salaryRows.find((entry) => entry.currency === postingCurrency);
  const salaryMine =
    frame.salaryRows.length === 0
      ? t("search:job.match.noPreference")
      : matchedRow !== undefined
        ? floor(matchedRow.currency, matchedRow.min)
        : postingCurrency !== undefined
          ? t("search:job.match.noRowForCurrency", { currency: postingCurrency })
          : frame.salaryRows.map((entry) => floor(entry.currency, entry.min)).join(sep);
  const salaryTheirs =
    salaryLabel(t, posting.baseSalary, locale) ?? t("search:job.match.undisclosed");
  const salaryUndisclosed =
    posting.baseSalary === undefined ||
    (posting.baseSalary.min === undefined && posting.baseSalary.max === undefined);

  // Work style compares the preferred office-frequency range with legacy remote state.
  const remoteLabels = new Map(remoteWorkOptions(t));
  const workstyleMine = t("search:job.match.officePrefix", {
    range: officeFrequencyRangeLabel(t, frameProfile.desiredOfficeFrequency),
  });
  const workstyleTheirs =
    posting.remote === undefined
      ? t("search:job.match.undisclosed")
      : (remoteLabels.get(posting.remote) ?? posting.remote);

  return [
    row(
      "occupation",
      occupationMine,
      occupationTheirs,
      jobOccupations.length === 0 ? "unknown" : assessment.occupation,
    ),
    row(
      "location",
      locationMine,
      locationTheirs,
      locationUndisclosed ? "undisclosed" : assessment.location,
    ),
    row("salary", salaryMine, salaryTheirs, salaryUndisclosed ? "undisclosed" : assessment.salary),
    row(
      "workstyle",
      workstyleMine,
      workstyleTheirs,
      posting.remote === undefined ? "undisclosed" : assessment.workstyle,
    ),
  ];
}

/**
 * Preference comparison stack: per axis, item + shared-predicate verdict
 * lead, then the candidate preference and the posting fact as labelled
 * value lines.
 */
function JobMatchList({
  frameProfile,
  frame,
  posting,
  assessment,
  fit,
}: {
  frameProfile: CandidatePostingView["frameProfile"];
  frame: JobFrame;
  posting: CandidatePostingView["posting"];
  assessment: JobFrameAssessment;
  fit: MatchFitByAxis | null;
}) {
  const { t, i18n } = useTranslation("search");
  const rows = buildMatchRows(t, i18n.language, frameProfile, frame, posting, assessment, fit);
  return <MatchList rows={rows} testId="match-list" />;
}

type LoaderData = Exclude<Route.ComponentProps["loaderData"], ReadFailed>;
type PanelData = Extract<LoaderData, { realm: "candidate" }>;
type FaceData = Extract<LoaderData, { face: "closed" | "paused" }>;
type PostingData = Exclude<LoaderData, FaceData | PanelData>;

/** The loader's arm: the stated face carries `face`, the posting never does. */
function isFace(loaderData: LoaderData): loaderData is FaceData {
  return "face" in loaderData;
}

/** The panel read's arm: the `_panel=1` answer carries `realm`, no page does. */
function isPanel(loaderData: LoaderData): loaderData is PanelData {
  return "realm" in loaderData;
}

/**
 * The stated face of a stopped recruitment (D-084): the mock's
 * `empty(kind, authenticated)` inside the candidate shell's vessel, the one
 * link to find other jobs, and the existing error banner — a stale tab's
 * interested POST lands its typed refusal here.
 */
function SearchJobFacePage({
  loaderData,
  actionData,
}: {
  loaderData: FaceData;
  actionData: Route.ComponentProps["actionData"];
}) {
  const { t } = useTranslation("jobs");
  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell space-y-4">
        {actionData !== undefined && "error" in actionData ? (
          <Banner variant="error" data-testid="interest-error">
            {actionData.error}
          </Banner>
        ) : null}
        <PublicJobFaceCard
          kind={loaderData.face}
          title={loaderData.title}
          organizationName={loaderData.organizationName}
          data-testid={`search-job-${loaderData.face}`}
          action={
            <ButtonLink to="/search" variant="solid" data-testid="search-job-face-browse">
              {t("public.face.browse")}
            </ButtonLink>
          }
        />
      </div>
    </main>
  );
}

export default function SearchJobPage({ loaderData: routeData, actionData }: Route.ComponentProps) {
  const loaderData = pageLoaderData(routeData);
  if (isPanel(loaderData)) {
    // The panel shape is fetcher wire, not a page (the decision detail's
    // posture): a hand-typed `?_panel=1` document request draws the body the
    // panel draws, inside the shell — no headline, no rail.
    return (
      <main className="mx-auto w-full max-w-shell p-6">
        <div className="mx-auto flex w-full max-w-shell flex-col gap-3">
          <CandidateMatchPanelBody view={loaderData.view} />
        </div>
      </main>
    );
  }
  // Two components, not one branch: the face and the posting have different
  // hook sets, and a revalidation may flip the loader's arm in place.
  return (
    <>
      <PublicJobArrival
        jobId={loaderData.jobId}
        face={isFace(loaderData) ? loaderData.face : "posting"}
      />
      {isFace(loaderData) ? (
        <SearchJobFacePage loaderData={loaderData} actionData={actionData} />
      ) : (
        <SearchJobPostingPage loaderData={loaderData} actionData={actionData} />
      )}
    </>
  );
}

function SearchJobPostingPage({
  loaderData,
  actionData,
}: {
  loaderData: PostingData;
  actionData: Route.ComponentProps["actionData"];
}) {
  const { t, i18n } = useTranslation("search");
  const { t: tJobs } = useTranslation("jobs");
  const {
    jobId,
    posting,
    mine,
    mutual,
    note,
    standing,
    outreachDraft,
    fit,
    candidacy,
    companyIntro,
    frameProfile,
    otherJobs,
    threadId,
    interestPreview,
    from,
  } = loaderData;
  const frame = frameFromProfile(frameProfile);
  const assessment = assessJobAgainstFrame(posting, frame);
  const locale = i18n.language;
  // The body is the public face's projection (ADR-0082): the same allowlist
  // the anonymous page and the employer's public preview draw, so a key the
  // public page would not show has no prop to arrive in here either. The
  // page reads the full posting only for what is the signed-in person's own
  // — the comparison, the materials, the hands.
  const view = publicJobPostingView(posting);
  const factChips = publicJobFactChips(tJobs, locale, view);
  const saved = mine.weak === "saved";
  // The note box (ADR-0235 §2, §4): the standing card's draft while the job
  // is a match. Otherwise show the outreach draft saved for this job. A standing card always
  // takes precedence so an
  // answer to a match does not open in the reaching-out tone. Below either,
  // an empty box (D-134 (4): the nightly application draft is not a step).
  // Edited in place, sent with the interest, never saved on its own.
  const noteBoxDraft = (standing === null ? outreachDraft : standing.draft) ?? "";
  const [noteText, setNoteText] = useState(noteBoxDraft);

  // With JS both page-embedded forms — the two interest hands — submit on
  // the page's ONE fetcher rail (§1-6): no navigation, no scrim, and the
  // router's default revalidation refreshes the rail's candidacy state.
  // toastFor is response-driven — in this UI `verb: "withdrawn"` arrives from
  // the toast's Undo button and from the permanent action to withdraw interest, both the same
  // `undo-interest`, so the completion wording needs
  // no carried context. Undo actions re-enter the SAME rail via
  // `submitPayload` (in-flight mutual exclusion included), on per-verb dedupe
  // keys (ADR-0138) so a later toast cannot evict a live undo window. Errors
  // stay on the existing `interest-error` Banner. The plain form post stays
  // as the no-JS leg (whose responses arrive through actionData below).
  const {
    data: saveData,
    submitSave,
    busy,
    submitPayload,
    retry,
  } = useInPageSave<SaveData | TransportFailed>((saved_) =>
    searchJobToast(saved_, {
      t,
      companyName: posting.hiringOrganization.name,
      undo: (action) => submitUndo(action),
    }),
  );
  // The three verbs are disabled while the rail carries any send — the rail
  // would drop the press — and only the pressed one spins (D-363). The note
  // box goes read-only under the interest's own send: an accepted interest
  // quotes the note as sent, so letters typed meanwhile would vanish.
  const { pressed, press } = usePressedHand(busy);
  const submitHand = (hand: string) => (event: FormEvent<HTMLFormElement>) => {
    if (submitSave(event)) press(hand);
  };
  /** Undo re-enters the rail with the byte payload the native form would carry. */
  const submitUndo = (action: "undo-interest" | "undo-pass"): void => {
    const form = new FormData();
    form.set("_action", action);
    submitPayload(form);
  };
  // The fetcher response outranks actionData in BOTH directions: a later
  // rail save must clear a banner left by an earlier no-JS post.
  const source = saveData ?? actionData;
  const errored = source !== undefined && "error" in source;
  // A send cut off before the verdict keeps the note and the pressed hand
  // on the page (D-248); the rail's `retry` sends the same hand again.
  const sendFailed = useSendFailed(source);
  // The card's lead block: the in-progress branch for an active candidacy,
  // else the pair's conversation door. Without one the two hands open the
  // card themselves, with no divider above them.
  const leadBlock = candidacy?.active === true || threadId !== null;

  const isMatch = standing !== null;
  const summaryId = "posting-application";
  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell space-y-4">
        {/* Keep job identity before the grid even when the action rail leads on narrow screens. */}
        <PageHeader
          title={<span data-testid="posting-title">{posting.title}</span>}
          // The private mark at the right end of the title row (D-153): the
          // one action this header holds, the same part the list cards and
          // the match card carry at the right end of the row with the job's
          // name.
          actions={<StarMark jobId={jobId} saved={saved} testId="job-star" />}
          description={
            <span className="flex flex-wrap items-center gap-2" data-testid="posting-facts">
              <span className="wrap-anywhere" data-testid="posting-org">
                {posting.hiringOrganization.name}
              </span>
              {isMatch ? (
                // The job page is the match's own page (ADR-0235 §2): while
                // the pair's card stands, the headline says so.
                <Chip tier={1} data-testid="posting-match-chip">
                  {t("job.matchChip")}
                </Chip>
              ) : null}
              {/* The four facts the public page's head wears, in its order
                  (wage, location, office, employment), as quiet chips under
                  the page title. Permission for side jobs is the one fact the public face
                  does not spell, shown to the signed-in reader alone. */}
              {factChips.map((chip) => (
                <Chip key={chip} tier="quiet">
                  {chip}
                </Chip>
              ))}
              {posting.sideJobAcceptance?.available === true ? (
                <Chip tier="quiet" data-testid="posting-side-job-chip">
                  {t("posting.sideJobOk")}
                </Chip>
              ) : null}
            </span>
          }
        />
        {errored ? (
          <Banner variant="error" data-testid="interest-error">
            {(source as { error: string }).error}
          </Banner>
        ) : null}
        {sendFailed !== null ? (
          <SendFailedBanner retry={sendFailed === "own" ? { send: retry, busy } : undefined} />
        ) : null}

        {mine.strong !== "interested" ? (
          <InterestSummary
            id={summaryId}
            company={posting.hiringOrganization.name}
            proposal={isMatch && standing.proposalOfferedAt !== null}
            preview={interestPreview}
          />
        ) : null}
        {/* The accepted narrow layout keeps the action rail in the first viewport. */}
        <DecisionFrame
          railLabel={t("job.railLabel")}
          bodyClassName="space-y-3"
          bodyTestId="posting-body"
          rail={
            <section className={CARD_CLASSES}>
              {candidacy?.active ? (
                // An active candidacy leads the card with progress navigation.
                <div className="space-y-3" data-testid="in-progress">
                  <p className="flex flex-wrap items-center gap-2 text-body text-fg">
                    {t("job.inProgress")}
                    <span data-testid="my-candidacy-state">
                      <StateChip state={candidacy.state} />
                    </span>
                  </p>
                  <div className="flex flex-col gap-2">
                    <ButtonLink
                      to={`/engagements/${jobId}`}
                      variant="solid"
                      className="min-h-11 w-full text-(length:--font-size-action)"
                      data-testid="applied-link"
                    >
                      {t("job.openEngagement")}
                    </ButtonLink>
                    {threadId !== null ? (
                      <Link
                        to={`/conversations/${threadId}`}
                        className={SUBTLE_LINK_CLASSES}
                        data-testid="open-thread"
                      >
                        {t("job.openThread")}
                      </Link>
                    ) : null}
                  </div>
                </div>
              ) : threadId !== null ? (
                // The pair's conversation exists without any candidacy —
                // the mutual-opened thread (ADR-0142) gets its door here,
                // above the two hands.
                <Link
                  to={`/conversations/${threadId}`}
                  className={SUBTLE_LINK_CLASSES}
                  data-testid="open-thread"
                >
                  {t("job.openThread")}
                </Link>
              ) : null}

              {/* The candidate's hands on a posting (product canon §3, D-087):
                    the note box with the interest verb — the decision, amber
                    while the job stands as a match card — the pass while a
                    card stands, and the private star below the row of hands. */}
              <div
                className={cn("space-y-3", leadBlock && "mt-4 border-border-soft border-t pt-4")}
              >
                {isMatch && standing.proposalOfferedAt !== null ? (
                  // The company's proposal on this job (ADR-0235 §2): the
                  // same chip the card wears, first in the box.
                  <p>
                    <MatchProposalChip
                      origin={standing.origin}
                      offeredAt={standing.proposalOfferedAt}
                      testId="posting-proposal-chip"
                    />
                  </p>
                ) : null}
                {mine.strong !== undefined ? (
                  // No strong verb, no row: `mutual` presupposes
                  // `interested`, so the mutual chip never loses its
                  // parent. The weak mark alone — the star on or taken off
                  // — is unmarked here: the star in the title row is its one
                  // face (D-094, D-153).
                  <p className="flex flex-wrap items-center gap-2">
                    <Chip tier={1} data-testid="my-verb">
                      {interestVerbLabel(t, mine.strong)}
                    </Chip>
                    {mutual ? (
                      <Chip tier={1} data-testid="mutual-badge">
                        {t("job.mutual")}
                      </Chip>
                    ) : null}
                  </p>
                ) : null}
                {mine.strong === "interested" && note !== null ? (
                  // The note as sent (product canon §6): quoted under the
                  // person's own standing verb, the way the company reads it.
                  <blockquote
                    className="border-border-soft border-l-2 pl-3 text-fg text-meta"
                    data-testid="my-note"
                  >
                    <span className="block text-fg-faint text-sub">{t("job.myNoteLead")}</span>
                    <span className="whitespace-pre-wrap">{note}</span>
                  </blockquote>
                ) : null}
                {mine.strong === "interested" ? (
                  // The interest stands (D-106): the box and the
                  // primary action step back — a second expression of interest
                  // would only stack another row — and, until the pair is
                  // mutual, the standing undo takes the primary's place
                  // under the chip and the quoted note: the outline
                  // secondary (never amber — a withdrawal is no decision
                  // record, §9) posting the toast's own `undo-interest`.
                  // Mutual is a fixed fact (D-059): no hand at all.
                  mutual ? null : (
                    <Form method="post" className="space-y-1.5" onSubmit={submitHand("withdraw")}>
                      <input type="hidden" name="_action" value="undo-interest" />
                      <Button
                        type="submit"
                        size="sm"
                        className={ACTION_BUTTON_CLASSES}
                        disabled={busy}
                        busy={pressed === "withdraw"}
                        data-testid="verb-withdraw-interest"
                      >
                        {t("job.withdrawInterest")}
                      </Button>
                    </Form>
                  )
                ) : (
                  <>
                    <InterestDetails preview={interestPreview} summaryId={summaryId} />
                    <MatchNoteBox
                      jobId={jobId}
                      companyName={posting.hiringOrganization.name}
                      note={noteText}
                      setNote={setNoteText}
                      action={`/search/${jobId}`}
                      testId="posting"
                      formId="posting-interest-form"
                      sending={pressed === "interested"}
                    />
                    {/* The box belongs to this form by `form=` (the no-JS post
                        carries the person's edit, not only the initial draft). */}
                    <Form
                      id="posting-interest-form"
                      method="post"
                      className="space-y-1.5"
                      onSubmit={submitHand("interested")}
                    >
                      <input type="hidden" name="_action" value="record-interest" />
                      <Button
                        type="submit"
                        size="sm"
                        className={ACTION_BUTTON_CLASSES}
                        disabled={busy}
                        busy={pressed === "interested"}
                        name="kind"
                        value="interested"
                        {...(isMatch && { intent: "human-decision" as const })}
                        aria-describedby={summaryId}
                        data-testid="verb-interested"
                      >
                        {t("job.tellInterested")}
                      </Button>
                      <p className={NOTE_CLASSES}>
                        {/* Decision 1: every road to a mutual keeps the
                            person's own screen naming the disclosure — so the
                            interest side names it for an on_match policy, and
                            only over a record a mutual would actually open
                            (D-040): not one already open, not one the person
                            closed by hand. The rule's one home is
                            `mutualOpensName`; the match card reads the same. */}
                        {interestPreview?.name === "opens"
                          ? t("job.interestedConsequenceMutualOpens")
                          : t("job.interestedConsequence")}
                      </p>
                    </Form>
                  </>
                )}
                {isMatch ? (
                  <Form method="post" className="space-y-1.5" onSubmit={submitHand("pass")}>
                    <input type="hidden" name="_action" value="pass-match" />
                    <Button
                      type="submit"
                      size="sm"
                      className={ACTION_BUTTON_CLASSES}
                      disabled={busy}
                      busy={pressed === "pass"}
                      data-testid="verb-pass-match"
                    >
                      {t("job.passMatch")}
                    </Button>
                  </Form>
                ) : null}
              </div>
            </section>
          }
          railRest={
            <section className={CARD_CLASSES}>
              <p className={KICKER_CLASSES}>{t("job.matchHeading")}</p>
              <JobMatchList
                frameProfile={frameProfile}
                frame={frame}
                posting={posting}
                assessment={assessment}
                fit={fit}
              />
            </section>
          }
        >
          {/* The body is the one home (D-134 (1)) the match card's slide-over
              draws too; the page passes its public projection and
              the two candidate-only pieces, never the posting itself. */}
          <JobPostingBody
            view={view}
            companyIntro={companyIntro}
            materialRequirements={posting.materialRequirements}
            otherJobs={otherJobs}
            carry={from.carry}
          />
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

// The settings modal opens over this route: a `?settings=`-only URL move
// (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";
