import { OperatorHelp } from "../components/operator-help";
import { loadInterestPreviews, type InterestPreview } from "../interest-preview.server";
import {
  type HomeStatusStripData,
  homeMatchedPausedPoint,
  homeStatusStripPoint,
} from "@matchwire/edition";
import type {
  AvailabilitySlotOutput,
  InterviewLeadTime,
  CandidateDecision,
  CandidateDecisionsTop,
  EmployerDecision,
  EmployerDecisionsTop,
  EndedEngagement,
  Engagement,
} from "@matchwire/schema";
import { getDb } from "@matchwire/db";
import {
  candidateProfileMatchReadiness,
  deriveMatchingLens,
  EMPLOYER_DECISION_KINDS,
} from "@matchwire/schema";
import type { CSSProperties, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { data, Link, redirect, useLocation, useSearchParams } from "react-router";
import type { ShouldRevalidateFunction } from "react-router";
import { keepThroughTimedReread } from "../lib/timed-reread";
import type { Route } from "./+types/home";
import { loadAvailabilityForDetail } from "../availability.server";
import { candidacyStateLabel } from "../components/candidacy-labels";
import {
  DECISION_KIND_ORDER,
  decisionKindLabels,
  JOURNEY_STAGE_ORDER,
  journeyStageLabels,
  nextActorLabels,
  nextWhatLabel,
  offerGuidance,
} from "../components/candidate-journey-labels";
import type { SuggestionSourceNames } from "../components/candidate-suggestions";
import {
  DecisionCard,
  type FactAnswerMaterial,
  useSettledFacts,
  useSettledProposals,
} from "../components/decision-card";
import type { MaterialAnswerMaterial } from "../decisions.server";
import { EmployerDecisionCard } from "../components/employer-decision-card";
import { FragmentPoint, webFragmentData } from "../components/fragment-point";
import { usePublicEntry } from "../components/public-entry";
import { CANDIDATE_HOME_PANEL_HOST } from "../components/candidate-decision-panel-host";
import { DecisionCalendarHost } from "../components/decision-calendar-panel";
import { DecisionChatHost } from "../components/decision-chat-panel";
import { JobReferenceListHost } from "../components/job-reference-panel";
import { ListDetailPanel } from "../components/list-detail-panel";
import { panelOpenHref } from "../components/panel-params";
import {
  employerDecisionKindLabels,
  JOB_BOARD_GROUP_ORDER,
  jobBoardGroupLabels,
} from "../components/employer-journey-labels";
import { mobilityLabel } from "../components/intent-labels";
import { navigationLabels } from "../components/navigation-labels";
import { parseSettingsTab, SETTINGS_PARAM } from "../components/settings-params";
import { EntranceFrame } from "../components/auth/entrance";
import { AppShell } from "../components/shell/app-shell";
import { LIST_FRAME_PROPS } from "../components/ui/answer-leave-focus";
import { Card, CardMeta, CardTitle } from "../components/ui/card";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "../components/ui/disclosure";
import { EmptyState } from "../components/ui/empty-state";
import { AlertIcon } from "../components/ui/icons";
import { StateChip } from "../components/ui/state-chip";
import { listOwnDecisionsTop, loadMaterialAnswerMaterial } from "../decisions.server";
import type { EmployerDayOneHref } from "../employer-day-one.server";
import type { AdvanceVerdict } from "../employer-decisions.server";
import { loadEndedEngagements, loadEngagements } from "../engagements.server";
import { PersonChip } from "../components/ui/person-chip";
import type { BoardJobView, StaffHomeData } from "../home-staff.server";
import { shouldRevalidateIgnoringSelection } from "../lib/selection-revalidate";
import {
  CANDIDATE_DECISIONS_HREF,
  CANDIDATE_HOME_HREF,
  candidateDecisionDetailHref,
  candidateDecisionsHref,
} from "../lib/candidate-home";
import { decisionKey } from "../lib/decision-key";
import { documentSearchParams, withQuery } from "../lib/document-request";
import { STAFF_DECISIONS_HREF, STAFF_HOME_HREF } from "../lib/staff-home";
import {
  LEAVING_CLASSES,
  STANDING_CLASSES,
  useVanishingEntries,
  useVisibleRefresh,
} from "../lib/vanishing";
import { isSettingsOnlyChange } from "../lib/settings-revalidate";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { formatZonedDateTime } from "../lib/zoned-time";
import { getInstance } from "../i18n/i18next.server";
import { parseLocaleHint } from "../i18n/locale";
import { loadProfile } from "../profile.server";
import { countMarketJobsNow } from "../report.server";
import { signInLocation } from "../auth/return-to.server";
import { getCandidateSession, signOutCandidateHeaders } from "../session.server";
import { loadCandidateShellData } from "../shell.server";
import { getStaffSession } from "../staff-session.server";
import { hasUnresolvedSummaryDraft } from "../import-tray.server";
import { resolveSuggestionSourceNames } from "../suggestions.server";

/**
 * `/` is the candidate home (ADR-0240). A candidate session always gets it,
 * whether or not a staff session coexists; the old `/?realm=candidate`
 * spelling is a permanent redirect to the bare path. A staff-only visitor is
 * forwarded to `/org` with the query intact, and an anonymous visitor sees the
 * shell-less landing page. This route never draws the staff home and never
 * runs either realm's gates. This standalone route composes its own shell.
 *
 * The staff home's content lives here as `StaffHomeContent` for `/org`
 * (`routes/org-home.tsx`): status, the decisions by kind, and a job board.
 * Evaluators receive only their role status and decision zone, never
 * management data.
 *
 * Candidate home shows mobility, the decisions by kind in canonical order,
 * and engagement progress. Decisions execute optimistically inline.
 */

/**
 * The candidate home names itself in the tab, in the words its loader carried;
 * the signed-out entrance is the product's front door and stays the bare name.
 * No `name="description"` here — `root.tsx` emits the one locale-resolved description for every route.
 */
export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.view === "candidate" ? loaderData.metaTitle : "matchwire" }];
}

/** Optional product-site link. Community installs stay self-contained when unset. */
export function marketingSiteUrl(): string | null {
  const raw = process.env.MW_MARKETING_SITE_URL?.trim();
  if (raw === undefined || raw === "") return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** A redirect whose target depends on the session is never cached (ADR-0240). */
const NO_STORE = { "Cache-Control": "no-store" } as const;
const HOME_CARDS_PER_KIND = 3;

/** `/signin`, carrying only the register arm and the locale hint across. */
function signInEntrance(requestUrl: URL): string {
  const params = new URLSearchParams();
  if (requestUrl.searchParams.get("intent") === "register") params.set("intent", "register");
  const localeHint = parseLocaleHint(requestUrl);
  if (localeHint !== null) params.set("locale", localeHint);
  return withQuery("/signin", params);
}

function dropOldRealmSpelling(requestUrl: URL, request: Request) {
  if (requestUrl.searchParams.has("realm")) {
    const params = documentSearchParams(request);
    params.delete("realm");
    throw redirect(withQuery(CANDIDATE_HOME_HREF, params), { status: 301, headers: NO_STORE });
  }
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const requestUrl = new URL(request.url);
  const wantsCandidate = requestUrl.searchParams.get("realm") === "candidate";
  const candidate = await getCandidateSession(request);
  if (candidate === null) {
    // A settings deep link carrying the old realm switch
    // (`/?realm=candidate&settings=<tab>`) is a candidate-owned destination:
    // send the visitor through sign-in with returnTo so the modal reopens on
    // the same tab afterwards. This rule precedes the bare realm switch below,
    // whose redirect carries no returnTo, and the staff forward, so a
    // staff-only visitor following an old candidate link still reaches the
    // candidate sign-in.
    const wantsCandidateSettings =
      parseSettingsTab(requestUrl.searchParams.get(SETTINGS_PARAM), "candidate") !== null;
    if (wantsCandidate && wantsCandidateSettings) {
      throw redirect(signInLocation("candidate", request));
    }
    // The old explicit candidate-realm URL without a candidate session must
    // sign in; the marketing site's create-your-agent CTA also carries
    // `intent=register` so the entrance opens on the register arm. The old URL
    // is rescued permanently, and the target depends on the session, so the
    // answer is never cached (ADR-0240).
    if (wantsCandidate) {
      throw redirect(signInEntrance(requestUrl), { status: 301, headers: NO_STORE });
    }
    // Preserve the query for staff bookmarks and emailed settings links. Let the staff
    // home loader enforce account requirements.
    if ((await getStaffSession(request)) !== null) {
      throw redirect(withQuery(STAFF_HOME_HREF, documentSearchParams(request)), {
        headers: NO_STORE,
      });
    }
    if (wantsCandidateSettings) throw redirect(signInLocation("candidate", request));
    if (requestUrl.searchParams.get("intent") === "register") {
      throw redirect(signInEntrance(requestUrl));
    }
    return { view: "landing", marketingSiteUrl: marketingSiteUrl() } as const;
  }
  // The old `?realm=` spelling is dropped for good once a candidate session
  // answers: keep every other parameter, 301, never cached (ADR-0240).
  dropOldRealmSpelling(requestUrl, request);
  const shell = await loadCandidateShellData(candidate);
  if (shell === null) {
    // Clear an orphaned session cookie when its person was erased mid-session.
    return data({ view: "landing", marketingSiteUrl: marketingSiteUrl() } as const, {
      headers: await signOutCandidateHeaders(request),
    });
  }
  // This standalone route must enforce candidate onboarding itself. Carry a
  // valid settings-modal parameter across the bounce — the modal stays
  // available during onboarding.
  if (!shell.onboarded) {
    const tab = parseSettingsTab(
      new URL(request.url).searchParams.get(SETTINGS_PARAM),
      "candidate",
    );
    throw redirect(tab === null ? "/profile" : `/profile?${SETTINGS_PARAM}=${tab}`);
  }
  const [top, profile, engagements, endedEngagements] = await Promise.all([
    listOwnDecisionsTop(request, { perKind: HOME_CARDS_PER_KIND }),
    loadProfile(candidate.personId),
    loadEngagements(candidate.personId),
    loadEndedEngagements(candidate.personId),
  ]);
  const mobility = profile?.resume.mobility;
  // The status row's gate is the two-axis intent derivation (ADR-0241) —
  // the same read the report's status and the agent's state rule use: a
  // person neither axis puts into matching reads their intent row and the
  // count is never computed; a side-job-only person counts under their
  // lens; no readable profile means no row at all.
  const lens = profile === null ? null : deriveMatchingLens(profile.resume);
  const intentOff = profile !== null && lens === null;
  // The market count: the published jobs matching can draw from for this
  // person, through the same derivation `/reports` shows.
  const marketJobCount =
    profile === null || lens === null
      ? null
      : (
          await countMarketJobsNow(getDb(), {
            personId: candidate.personId,
            resume: profile.resume,
          })
        ).total;
  // Availability is always required, including the engagement board time zone.
  // The fact cards ride the top read itself — their source-line
  // names resolve below.
  const factSuggestions = top.fact.entries.map((entry) => entry.suggestion);
  const [
    availability,
    materialAnswer,
    factSourceNames,
    { mutualOpensByOrganization, interestPreviews },
  ] = await Promise.all([
    loadAvailabilityForDetail(candidate.personId),
    // The material cards' picker shelf + delegation boundary.
    top.material.entries.length > 0 ? loadMaterialAnswerMaterial(request) : Promise.resolve(null),
    // Source-line display names for the fact cards — empty when none stands.
    resolveSuggestionSourceNames(candidate.personId, factSuggestions),
    loadInterestPreviews(
      candidate.personId,
      top.match.entries.map((entry) => entry.organizationId),
      top.proposal.entries.map((entry) => entry.ref),
    ),
  ]);
  // The basics ask card's primary CTA swaps to the draft-review deep link
  // while an unresolved imported summary draft stands —
  // deterministic (a review recompute), dialed only when a basics-targeted
  // fact will actually render.
  const wantsSummaryDraft =
    profile !== null &&
    factSuggestions.some((suggestion) => suggestion.target.sectionId === "basics");
  const hasSummaryDraft = wantsSummaryDraft
    ? await hasUnresolvedSummaryDraft(candidate.personId, profile.resume)
    : false;
  const { t } = getInstance(context);
  return {
    view: "candidate",
    metaTitle: t("home:candidate.metaTitle"),
    shell,
    top,
    engagements,
    endedEngagements,
    factSourceNames,
    hasSummaryDraft,
    // Agent eligibility and inline work-entry append are distinct: a new
    // graduate may have assessable education while still lacking a work row.
    hasProfileMaterial:
      profile === null ? false : candidateProfileMatchReadiness(profile.resume).ready,
    // The run-state derivation's third interlock — the home empty
    // state mirrors the dormant-reason precedence (material before locations).
    hasDesiredLocations: (profile?.resume.desiredLocations?.length ?? 0) > 0,
    hasWorkEntry: (profile?.resume.work?.length ?? 0) > 0,
    mobility,
    // True exactly when the profile was read and neither intent axis is
    // outward: the status row states the intent instead of a count.
    intentOff,
    marketJobCount,
    availabilitySlots: availability.slots,
    timeZone: availability.timeZone,
    leadTime: availability.leadTime,
    materialAnswer,
    mutualOpensByOrganization,
    interestPreviews,
  } as const;
}

const CARD_LINK_CLASSES = "block no-underline";
// A link standing alone on its line (an entrance, a status row, a "see all",
// an empty face's action) wears the coarse hit box (D-212); the one link that
// sits inside a sentence keeps the bare face — WCAG 2.5.8's own exception.
const LINK_CLASSES = cn(STANDALONE_LINK_CLASSES, "text-meta");
const INLINE_LINK_CLASSES = cn("inline-link rounded-input text-meta", FOCUS_RING);

/**
 * Staff status uses only supplied facts: published jobs, this week's considered
 * candidates once there is a match, and the report link. A module's line about the
 * organization's present state, when its `load` answered one, stands last on
 * a row of its own across the strip, in each of the three faces; without
 * one, the strip is its own cells alone.
 */
function StaffStatusStrip({
  board,
  weekConsidered,
  dayOneHref,
  moduleLine,
}: {
  board: readonly BoardJobView[];
  /** This week's considered candidates over the published jobs; null before the first match. */
  weekConsidered: number | null;
  /** Day-one destination supplied only while no job is published. */
  dayOneHref: EmployerDayOneHref | null;
  /** What the loader got for `homeStatusStripPoint`, or `undefined` for nothing. */
  moduleLine: HomeStatusStripData | undefined;
}) {
  const { t } = useTranslation("home");
  const published = board.filter((job) => job.published);
  const strip = (children: ReactNode) => (
    <section
      aria-label={t("staffHome.statusStrip")}
      className="flex flex-wrap items-center gap-x-card-tight gap-y-2.5 rounded-row border border-border-soft bg-surface px-card-tight py-2.5 text-meta shadow-card"
      data-testid="home-status-strip"
    >
      {children}
      {moduleLine === undefined ? null : (
        <div className="min-w-0 basis-full" data-testid="home-status-strip-module">
          <FragmentPoint point={homeStatusStripPoint} data={moduleLine} />
        </div>
      )}
    </section>
  );
  // With no published jobs, show the empty fact and its state-dependent next step.
  if (published.length === 0) {
    const href = dayOneHref ?? "/jobs/new";
    return strip(
      <>
        <span className="inline-flex items-baseline gap-2 text-meta">
          <span className="text-fg-faint text-sub">{t("staffHome.day1NoJobsLabel")}</span>
          <span className="text-fg" data-testid="home-published-count">
            {t("staffHome.day1NoJobsValue")}
          </span>
        </span>
        <Link to={href} className={LINK_CLASSES} data-testid="home-day1-entry">
          {href === "/company" ? t("staffHome.day1EntryCompany") : t("staffHome.day1EntryFirstJob")}
        </Link>
      </>,
    );
  }
  // Publication is the delegation: one published job means the
  // agent is already at work. Its first match brings a number, and with it the row below.
  if (published.length === 1 && weekConsidered === null) {
    return strip(
      <>
        <span className="inline-flex items-baseline gap-2 text-meta">
          <span className="text-fg-faint text-sub">{t("staffHome.publishedJobsLabel")}</span>
          <span className="text-fg" data-testid="home-published-count">
            {t("staffHome.publishedJobsValue", { publishedCount: "1" })}
          </span>
        </span>
        <span className="inline-flex items-baseline gap-2 text-meta">
          <span className="text-fg-faint text-sub">{t("staffHome.day1AgentLabel")}</span>
          <span className="text-fg" data-testid="home-day1-agent">
            {t("staffHome.day1AgentStarted")}
          </span>
        </span>
      </>,
    );
  }
  // The whole row opens the report. Name the destination without implying that anyone has
  // viewed it.
  return strip(
    <Link
      to="/report"
      className={cn(LINK_CLASSES, "flex flex-1 flex-wrap items-center gap-x-card-tight gap-y-2.5")}
      data-testid="home-report-link"
    >
      <span className="inline-flex items-baseline gap-2 text-meta">
        <span className="text-fg-faint text-sub">{t("staffHome.publishedJobsLabel")}</span>
        <span className="text-fg" data-testid="home-published-count">
          {t("staffHome.publishedJobsValue", { publishedCount: String(published.length) })}
        </span>
      </span>
      {weekConsidered === null ? null : (
        <span className="inline-flex items-baseline gap-2 text-meta">
          <span className="text-fg-faint text-sub">{t("staffHome.weekConsideredLabel")}</span>
          <span className="text-fg tabular-nums" data-testid="home-week-considered">
            {weekConsidered}
          </span>
        </span>
      )}
      <span className="ml-auto">{t("staffHome.reportLink")}</span>
    </Link>,
  );
}

/**
 * Candidate status uses only supplied facts. Out of matching (neither intent
 * axis outward — the loader's `intentOff`), the row states the job-change
 * intent and its change link; in matching, it is the staff row's candidate
 * twin — the count of published jobs matching can draw from and the report
 * destination as ONE `/reports` door (the number is the report's own, see
 * `countMarketJobsNow`). Nothing renders when the profile could not be read
 * (no intent verdict, no count).
 */
function CandidateStatusStrip({
  mobility,
  intentOff,
  marketJobCount,
}: {
  mobility: string | undefined;
  /** The loader's two-axis verdict: true = state the intent, never a count. */
  intentOff: boolean;
  /** null = no readable profile, or out of matching (never computed). */
  marketJobCount: number | null;
}) {
  const { t } = useTranslation("home");
  const strip = (children: ReactNode) => (
    <section
      aria-label={t("candidate.statusStrip")}
      className="flex flex-wrap items-center gap-x-card-tight gap-y-2.5 rounded-row border border-border-soft bg-surface px-card-tight py-2.5 text-meta shadow-card"
      data-testid="home-status-strip"
    >
      {children}
    </section>
  );
  if (intentOff) {
    return strip(
      <span className="inline-flex items-baseline gap-2 text-meta">
        <span className="text-fg-faint text-sub">{t("candidate.intentLabel")}</span>
        <span className="text-fg" data-testid="home-intent-value">
          {mobilityLabel(t, mobility)}
        </span>
        <Link
          to="/conditions"
          className={cn(LINK_CLASSES, "text-sub")}
          data-testid="home-intent-change"
        >
          {t("candidate.intentChange")}
        </Link>
      </span>,
    );
  }
  if (marketJobCount === null) return null;
  return strip(
    <Link
      to="/reports"
      className={cn(LINK_CLASSES, "flex flex-1 flex-wrap items-center gap-x-card-tight gap-y-2.5")}
      data-testid="home-market-link"
    >
      <span className="inline-flex items-baseline gap-2 text-meta">
        <span className="text-fg-faint text-sub">{t("candidate.marketLabel")}</span>
        <span className="text-fg" data-testid="home-market-count">
          {t("candidate.marketValue", { jobCount: String(marketJobCount) })}
        </span>
      </span>
      <span className="ml-auto">{t("candidate.reportLink")}</span>
    </Link>,
  );
}

/**
 * Evaluator status contains only the role cell. Published-job and report data
 * are absent from both loader output and DOM.
 */
function EvaluatorStatusStrip() {
  const { t } = useTranslation("home");
  return (
    <section
      aria-label={t("staffHome.statusStrip")}
      className="flex flex-wrap items-center gap-x-card-tight gap-y-2.5 rounded-row border border-border-soft bg-surface px-card-tight py-2.5 text-meta shadow-card"
      data-testid="home-status-strip"
    >
      <span className="inline-flex items-baseline gap-2 text-meta">
        <span className="text-fg-faint text-sub">{t("staffHome.evaluatorRoleLabel")}</span>
        <span>
          <span className="block text-fg" data-testid="home-evaluator-role">
            {t("staffHome.evaluatorRoleValue")}
          </span>
          <span className="block text-fg-muted text-sub">{t("staffHome.evaluatorRoleHint")}</span>
        </span>
      </span>
    </section>
  );
}

/**
 * Keep the same kind order and totals as the full queue, even though each preview shows
 * at most three decisions. Candidate links open the person panel on this page without
 * taking the user to the full queue. At zero credit, keep the matched section visible
 * without a count (ADR-0133, D-136).
 */
function StaffDecisionsZone({
  top,
  total,
  advanceVerdicts,
  matchingPaused,
}: {
  top: EmployerDecisionsTop;
  /** The person's open-decision ledger total (`shell.decisionCount`). */
  total: number;
  advanceVerdicts: Record<string, AdvanceVerdict>;
  /** The shell's one pause read: the matched section folds on it. */
  matchingPaused: boolean;
}) {
  const { t } = useTranslation("home");
  const [searchParams] = useSearchParams();
  // The person panel opens over whichever path draws this home.
  const { pathname } = useLocation();
  const kindLabels = employerDecisionKindLabels(t);
  // The standing kinds in the canonical order (D-087): a kind with
  // nothing standing has no section.
  const standing = EMPLOYER_DECISION_KINDS.filter(
    (kind) => top[kind].totalCount > 0 || (kind === "matched" && matchingPaused),
  );
  // The matched section re-reads every 15 seconds while visible (R5/R9); a
  // card the read dropped — the candidate passed, or answered elsewhere —
  // fades out before it leaves the section.
  useVisibleRefresh(top.matched.totalCount > 0);
  const shownMatched = useVanishingEntries(top.matched.entries, decisionKey);
  const entries: readonly EmployerDecision[] = standing.flatMap(
    (kind) => top[kind].entries as readonly EmployerDecision[],
  );
  const candidateRows = [
    ...new Set(
      entries.flatMap((entry) => (entry.subject.personId === null ? [] : [entry.subject.personId])),
    ),
  ];

  return (
    <section aria-label={t("staffHome.decisionsHeading")} data-testid="home-decisions">
      <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="m-0 font-bold text-fg text-title">{t("staffHome.decisionsHeading")}</h2>
        <Link
          to={STAFF_DECISIONS_HREF}
          className={cn(LINK_CLASSES, "ml-auto")}
          data-testid="home-see-all"
        >
          {t("staffHome.seeAll", { total: String(total) })}
        </Link>
      </div>
      {standing.length === 0 ? (
        <EmptyState
          title={t("staffHome.decisionsEmptyTitle")}
          description={t("staffHome.decisionsEmptyNote")}
          // empty-action-none: No decisions remain. The shell always links to Decisions.
          action={null}
          data-testid="home-decisions-empty"
        />
      ) : (
        standing.map((kind) => {
          const bucket = top[kind];
          const cards = bucket.entries as readonly EmployerDecision[];
          const rest = bucket.totalCount - cards.length;
          if (kind === "matched" && matchingPaused) {
            return (
              <section
                key={kind}
                aria-label={kindLabels[kind]}
                className="mb-5"
                data-testid={`home-kind-${kind}`}
              >
                <h3 className="m-0 mb-2 font-bold text-fg text-meta">{kindLabels[kind]}</h3>
                <FragmentPoint point={homeMatchedPausedPoint} testId="home-matched-paused" />
              </section>
            );
          }
          return (
            <section
              key={kind}
              aria-label={kindLabels[kind]}
              className="mb-5 outline-none"
              data-testid={`home-kind-${kind}`}
              {...LIST_FRAME_PROPS}
            >
              <h3 className="m-0 mb-2 flex items-baseline gap-2 font-bold text-fg text-meta">
                {kindLabels[kind]}
                <span
                  className="font-normal text-fg-faint text-sub"
                  data-testid={`home-kind-count-${kind}`}
                >
                  {t("staffHome.kindCount", { kindCount: String(bucket.totalCount) })}
                </span>
              </h3>
              <div className="flex flex-col gap-3">
                {(kind === "matched"
                  ? shownMatched
                  : cards.map((entry) => ({ entry, leaving: false }))
                ).map(({ entry, leaving }) => (
                  <div
                    key={decisionKey(entry)}
                    className={leaving ? LEAVING_CLASSES : STANDING_CLASSES}
                    data-leaving={leaving ? "true" : undefined}
                  >
                    {/* The section's heading names the kind; the card wears no chip. */}
                    <EmployerDecisionCard
                      decision={entry}
                      advanceVerdict={advanceVerdicts[entry.ref]}
                      {...(entry.subject.personId !== null && {
                        personPanelHref: panelOpenHref(
                          pathname,
                          searchParams,
                          entry.subject.personId,
                        ),
                      })}
                    />
                  </div>
                ))}
              </div>
              {rest > 0 ? (
                <p className="m-0 mt-2">
                  <Link
                    // The section's door lands on this kind's own tab (R2).
                    to={`${STAFF_DECISIONS_HREF}?tab=${kind}`}
                    className={LINK_CLASSES}
                    data-testid={`home-kind-more-${kind}`}
                  >
                    {t("staffHome.moreOfKind", { restCount: String(rest) })}
                  </Link>
                </p>
              ) : null}
            </section>
          );
        })
      )}
      <ListDetailPanel
        accept={["candidate", "decision"]}
        rows={{
          candidate: candidateRows,
          decision: entries.map((entry) => `${entry.kind}:${entry.ref}`),
        }}
        advanceVerdicts={advanceVerdicts}
      />
    </section>
  );
}

/**
 * Job board projects the three groups supplied by `listJobBoardGroups`; group
 * classification stays in the read model. Owner chips use the same resolved
 * names as the job ledger and disappear when absent. Active cards show pipeline
 * and decision facts, including stalled-stage or routed-decision evidence.
 * Unroutable decisions link to people configuration without changing routing.
 * Preparing cards show only draft and delegation facts. Every card opens its
 * job room, and warnings use the semantic warning treatment reserved for risk.
 */
function JobBoardZone({ board }: { board: readonly BoardJobView[] }) {
  const { t } = useTranslation("home");
  const groupLabels = jobBoardGroupLabels(t);
  const kindLabels = employerDecisionKindLabels(t);
  const groups: Record<(typeof JOB_BOARD_GROUP_ORDER)[number], readonly BoardJobView[]> = {
    attention: board.filter((job) => job.group === "attention"),
    moving: board.filter((job) => job.group === "moving"),
    preparing: board.filter((job) => job.group === "preparing"),
  };
  return (
    <section aria-label={t("staffHome.boardHeading")} data-testid="home-board">
      <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="m-0 font-bold text-fg text-title">{t("staffHome.boardHeading")}</h2>
        {board.length > 0 ? (
          <span className="text-fg-faint text-sub" data-testid="home-board-count">
            {t("staffHome.boardCount", { jobsCount: String(board.length) })}
          </span>
        ) : null}
        <Link to="/jobs" className={cn(LINK_CLASSES, "ml-auto")} data-testid="home-board-all">
          {t("staffHome.boardSeeAll")}
        </Link>
      </div>
      {board.length === 0 ? (
        <EmptyState
          title={t("staffHome.boardEmptyTitle")}
          action={
            <Link to="/jobs/new" className={LINK_CLASSES} data-testid="home-board-first-job">
              {t("staffHome.boardEmptyCta")}
            </Link>
          }
          data-testid="home-board-empty"
        />
      ) : (
        JOB_BOARD_GROUP_ORDER.map((group) => {
          const items = groups[group];
          if (items.length === 0) return null;
          return (
            <section
              key={group}
              aria-label={groupLabels[group]}
              className="mb-4"
              data-testid={`home-board-group-${group}`}
            >
              <h3 className="m-0 mb-2 font-semibold text-fg-faint text-meta">
                {groupLabels[group]}
                <span className="ml-2 font-normal">
                  {t("staffHome.boardGroupCount", { groupCount: String(items.length) })}
                </span>
              </h3>
              <div className="flex flex-col gap-2">
                {items.map((job) => (
                  // Stretch the title link across the card so a separate people
                  // link can remain valid without nesting anchors.
                  <Card
                    key={job.jobId}
                    className="relative rounded-row px-4 py-3.5 hover:bg-surface-2"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <CardTitle as="h4" className="font-semibold text-body">
                        <Link
                          to={`/jobs/${job.jobId}`}
                          // The title is the card's one link: the ::after pane
                          // takes the whole card, the title's own box takes the
                          // coarse 44 (`flex` so the min-size holds, D-212).
                          className={cn(
                            CARD_LINK_CLASSES,
                            "wrap-anywhere coarse-hit-target flex items-center rounded-card after:absolute after:inset-0 after:rounded-card",
                            FOCUS_RING,
                          )}
                          data-testid={`home-board-job-${job.jobId}`}
                        >
                          {job.title}
                        </Link>
                      </CardTitle>
                      {job.owners !== null ? (
                        // Match the ledger's resolved owner vocabulary; null never
                        // produces an invented addressee. Label + person chips —
                        // the mock's avatar+full-name form, no honorific.
                        <span
                          className="inline-flex flex-wrap items-center gap-2 text-fg-muted text-sub"
                          data-testid={`home-board-owners-${job.jobId}`}
                        >
                          {t("staffHome.boardOwnersLabel")}
                          {job.owners.map((owner, index) => (
                            <PersonChip
                              // biome-ignore lint/suspicious/noArrayIndexKey: Only name and avatarUrl reach this static list. Without IDs, reordering or partial updates, position is the only stable key.
                              key={index}
                              name={owner.name}
                              avatarUrl={owner.avatarUrl}
                            />
                          ))}
                        </span>
                      ) : null}
                    </div>
                    {job.group === "preparing" ? (
                      // Preparing = an unpublished draft (publication
                      // is the delegation).
                      <CardMeta className="mt-0.5">{t("staffHome.boardDraftNote")}</CardMeta>
                    ) : (
                      <>
                        <CardMeta className="mt-0.5 flex flex-wrap gap-x-3">
                          <span>
                            {t("staffHome.boardActive", {
                              activeCount: String(job.activeCandidacyCount),
                            })}
                          </span>
                          <span data-testid={`home-board-pending-${job.jobId}`}>
                            {t("staffHome.boardPendingDecisions", {
                              pendingCount: String(job.pendingDecisionCount),
                            })}
                          </span>
                          {/* The people the job room's band lists (D-132):
                              the matched candidates standing on the job and
                              the company's own standing proposals that are
                              not mutual — one number here and on the band's
                              heading. Never part of pending decisions. Folded with the
                              band at zero credit (null, D-136 (2)). */}
                          {job.peopleCount !== null ? (
                            <span data-testid={`home-board-people-${job.jobId}`}>
                              {t("staffHome.boardPeople", {
                                peopleCount: job.peopleCount,
                              })}
                            </span>
                          ) : null}
                        </CardMeta>
                        {job.stall !== null ? (
                          <p
                            className="m-0 mt-1.5 text-fg-muted text-sub"
                            data-testid={`home-board-stall-${job.jobId}`}
                          >
                            <AlertIcon className="mr-1 size-3.5" />
                            {t("staffHome.boardStallDays", {
                              stallDays: String(job.stall.days),
                            })}
                            {job.stall.stage !== null
                              ? t("staffHome.boardStallStage", {
                                  stage: candidacyStateLabel(t, job.stall.stage),
                                })
                              : null}
                          </p>
                        ) : job.group === "attention" &&
                          job.oldestDecisionWaitingDays !== null &&
                          job.staleDecisionKindCounts.length > 0 ? (
                          <p
                            className="m-0 mt-1.5 text-fg-muted text-sub"
                            data-testid={`home-board-decision-wait-${job.jobId}`}
                          >
                            <AlertIcon className="mr-1 size-3.5" />
                            {
                              // The structured row: max elapsed days + per-kind
                              // stale counts, never an assembled sentence.
                              t("staffHome.boardDecisionWaiting", {
                                waitingDays: String(job.oldestDecisionWaitingDays),
                                kindCounts: job.staleDecisionKindCounts
                                  .map((entry) =>
                                    t("staffHome.boardDecisionWaitingKindCount", {
                                      kind: kindLabels[entry.kind],
                                      // `count` is i18next's plural trigger — the
                                      // ICU argument deliberately avoids it.
                                      kindCount: String(entry.count),
                                    }),
                                  )
                                  .join(t("staffHome.boardDecisionWaitingKindSeparator")),
                              })
                            }
                            {job.staleDecisionAddressees.length > 0 ? (
                              // The addressees as person chips:
                              // avatar + full name, one chip per person.
                              <span
                                className="ml-2 inline-flex flex-wrap items-center gap-1.5 align-middle"
                                data-testid={`home-board-decision-names-${job.jobId}`}
                              >
                                {job.staleDecisionAddressees.map((addressee, index) => (
                                  <PersonChip
                                    // biome-ignore lint/suspicious/noArrayIndexKey: Only name and avatarUrl reach this static list. Without IDs, reordering or partial updates, position is the only stable key.
                                    key={index}
                                    name={addressee.name}
                                    avatarUrl={addressee.avatarUrl}
                                  />
                                ))}
                              </span>
                            ) : null}
                            {job.unroutableDecisionCount > 0 ? (
                              // Explain every remaining unroutable wait and offer
                              // people configuration without mutating routing.
                              <span
                                className="ml-2"
                                data-testid={`home-board-unroutable-${job.jobId}`}
                              >
                                {t("staffHome.boardUnroutableNote")}
                                <Link
                                  to={`/jobs/${job.jobId}/brief`}
                                  className={cn(INLINE_LINK_CLASSES, "relative")}
                                >
                                  {t("staffHome.boardUnroutableLink")}
                                </Link>
                                {t("staffHome.boardUnroutableClose")}
                              </span>
                            ) : null}
                          </p>
                        ) : null}
                      </>
                    )}
                  </Card>
                ))}
              </div>
            </section>
          );
        })
      )}
    </section>
  );
}

/**
 * Candidate decision zone renders up to three oldest items per kind, remaining
 * counts, and an empty state. The profile-fact requests are one kind among
 * the others: they count, they queue, and they never replace the
 * empty state.
 */
function CandidateDecisionsZone({
  top,
  factSourceNames,
  hasProfileMaterial,
  hasDesiredLocations,
  hasWorkEntry,
  hasSummaryDraft = false,
  availabilitySlots,
  timeZone,
  leadTime,
  materialAnswer,
  mutualOpensByOrganization,
  interestPreviews,
}: {
  top: CandidateDecisionsTop;
  factSourceNames?: SuggestionSourceNames;
  hasProfileMaterial: boolean;
  hasDesiredLocations: boolean;
  hasWorkEntry: boolean;
  /** An unresolved imported summary draft stands. */
  hasSummaryDraft?: boolean;
  availabilitySlots: readonly AvailabilitySlotOutput[];
  timeZone: string | null;
  leadTime: InterviewLeadTime | null;
  materialAnswer?: MaterialAnswerMaterial;
  /** Per company, whether a match card's interested would open the name. */
  mutualOpensByOrganization?: Record<string, boolean>;
  interestPreviews?: Record<string, InterestPreview>;
}) {
  const { t } = useTranslation("home");
  const kindLabels = decisionKindLabels(t);
  const total = DECISION_KIND_ORDER.reduce((sum, kind) => sum + top[kind].totalCount, 0);
  // A proposal item whose last row was answered interested stays on this
  // visit with its chat door after the revalidation drops the seat (D-059); the section
  // renders for it even when nothing is left to decide.
  const proposals = useSettledProposals(top.proposal.entries);
  const holdsSettledProposal = proposals.entries.length > top.proposal.entries.length;
  // A fact request answered on this visit keeps its settled face the same way: the section stays
  // while the settled card is on screen.
  const facts = useSettledFacts(top.fact.entries);
  const holdsSettledFact = facts.entries.length > top.fact.entries.length;
  // The match section re-reads every 15 seconds while visible;
  // a card the read dropped fades out before it leaves the section.
  useVisibleRefresh(top.match.totalCount > 0);
  const shownMatches = useVanishingEntries(top.match.entries, decisionKey);
  // The match door keeps the current query and adds the selection (R1).
  const [searchParams] = useSearchParams();
  const { pathname } = useLocation();
  const factMaterial = (ref: string): FactAnswerMaterial => ({
    sourceNames: factSourceNames ?? {},
    hasWorkEntry,
    hasSummaryDraft,
    outcome: facts.outcomeOf(ref),
    onResolve: facts.resolve,
  });

  return (
    <section aria-label={t("candidate.decisionsHeading")} data-testid="home-decisions">
      <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="m-0 font-bold text-fg text-title">{t("candidate.decisionsHeading")}</h2>
        <Link
          to={CANDIDATE_DECISIONS_HREF}
          className={cn(LINK_CLASSES, "ml-auto")}
          data-testid="home-see-all"
        >
          {t("candidate.seeAll", { total: String(total) })}
        </Link>
      </div>
      {total === 0 && !holdsSettledProposal && !holdsSettledFact ? (
        !hasProfileMaterial ? (
          // The empty-profile guidance is decided by the shared deterministic
          // assessment projection, never by LLM-derived suggestions.
          <EmptyState
            title={t("candidate.noMaterialTitle")}
            description={t("candidate.noMaterialNote")}
            action={
              <Link to="/profile" className={LINK_CLASSES} data-testid="home-no-material-write">
                {t("candidate.noMaterialAction")}
              </Link>
            }
            data-testid="home-no-material"
          />
        ) : !hasDesiredLocations ? (
          // The locations empty state: the run-state derivation's
          // next dormant reason after material — one next step at a time, so
          // it renders only once material exists. Neutral tokens only (§9):
          // a setup prompt is not a human decision.
          <EmptyState
            title={t("candidate.noLocationsTitle")}
            description={t("candidate.noLocationsNote")}
            action={
              <Link to="/conditions" className={LINK_CLASSES} data-testid="home-no-locations-set">
                {t("candidate.noLocationsAction")}
              </Link>
            }
            data-testid="home-no-locations"
          />
        ) : (
          <EmptyState
            title={t("candidate.decisionsEmptyTitle")}
            description={t("candidate.decisionsEmptyNote")}
            // empty-action-none: No decisions remain. The shell always links to Decisions.
            action={null}
            data-testid="home-decisions-empty"
          />
        )
      ) : (
        DECISION_KIND_ORDER.map((kind) => {
          const bucket = top[kind];
          const entries: readonly CandidateDecision[] =
            kind === "proposal"
              ? proposals.entries
              : kind === "fact"
                ? facts.entries
                : bucket.entries;
          if (bucket.totalCount === 0 && entries.length === 0) return null;
          const rest = bucket.totalCount - Math.min(bucket.entries.length, HOME_CARDS_PER_KIND);
          // The seat's first three, plus every held proposal (they follow the
          // loader's entries and must not fall off the three-card cut).
          const visible = [
            ...entries.slice(0, HOME_CARDS_PER_KIND),
            ...entries.slice(Math.max(HOME_CARDS_PER_KIND, bucket.entries.length)),
          ];
          return (
            <section
              key={kind}
              aria-label={kindLabels[kind]}
              className="mb-5 outline-none"
              data-testid={`home-kind-${kind}`}
              {...LIST_FRAME_PROPS}
            >
              <h3 className="m-0 mb-2 flex items-baseline gap-2 font-bold text-fg text-meta">
                {kindLabels[kind]}
                {bucket.totalCount > 0 ? (
                  // A held proposal alone (nothing left to decide) prints no count.
                  <span
                    className="font-normal text-fg-faint text-sub"
                    data-testid={`home-kind-count-${kind}`}
                  >
                    {t("candidate.kindCount", { kindCount: String(bucket.totalCount) })}
                  </span>
                ) : null}
              </h3>
              <div className="flex flex-col gap-3">
                {(kind === "match"
                  ? shownMatches
                  : visible.map((entry) => ({ entry, leaving: false }))
                ).map(({ entry, leaving }) => (
                  <div
                    key={decisionKey(entry)}
                    className={leaving ? LEAVING_CLASSES : STANDING_CLASSES}
                    data-leaving={leaving ? "true" : undefined}
                  >
                    <DecisionCard
                      decision={entry}
                      availabilitySlots={availabilitySlots}
                      timeZone={timeZone}
                      leadTime={leadTime}
                      materialAnswer={materialAnswer}
                      {...(entry.kind === "fact" && { factAnswer: factMaterial(entry.ref) })}
                      {...(entry.kind === "match" && {
                        interestPreview: interestPreviews?.[entry.organizationId],
                        mutualOpensName: mutualOpensByOrganization?.[entry.organizationId] ?? false,
                      })}
                      {...(entry.kind === "proposal" && {
                        mutualOpensName: mutualOpensByOrganization?.[entry.ref] ?? false,
                      })}
                      onProposalSettled={proposals.settle}
                      // The home door lands on the queue with this decision's
                      // panel already open — the loop entrance in one move. The
                      // fact seat is the exception:
                      // its answers post to the seat's own action, so the door
                      // navigates there directly. The match card is the other:
                      // its panel is a reading of the job page with no hands, so
                      // it opens over THIS page (the employer home's posture),
                      // keeping the current query and changing the selection
                      // alone — no loader runs.
                      detailHref={
                        entry.kind === "fact"
                          ? candidateDecisionDetailHref("fact", entry.ref)
                          : entry.kind === "match"
                            ? panelOpenHref(pathname, searchParams, `match:${entry.jobId}`)
                            : candidateDecisionsHref({ panel: `${entry.kind}:${entry.ref}` })
                      }
                      detailPreventScrollReset={entry.kind === "match"}
                    />
                  </div>
                ))}
              </div>
              {rest > 0 ? (
                <p className="m-0 mt-2">
                  <Link
                    // The section's door lands on this kind's own tab (R2).
                    to={candidateDecisionsHref({ tab: kind })}
                    className={LINK_CLASSES}
                    data-testid={`home-kind-more-${kind}`}
                  >
                    {t("candidate.moreOfKind", { restCount: String(rest) })}
                  </Link>
                </p>
              ) : null}
            </section>
          );
        })
      )}
      {/* The match panel over the home: rows = the section's cards
          in display order, walked with the same kernel as /decisions. Only
          `match:` opens here — the other kinds' doors lead to the queue. */}
      <ListDetailPanel
        accept={["decision"]}
        rows={{ decision: shownMatches.map(({ entry }) => `match:${entry.jobId}`) }}
        host={CANDIDATE_HOME_PANEL_HOST}
      />
    </section>
  );
}

/**
 * A board row's key and door by its seat (D-061): a job opens its ledger
 * page; the agreed terms (ADR-0229) open their chat — the seat's house until
 * the follow-up issue builds one. The schema pins exactly one seat id.
 */
function seatDoor(row: {
  jobId: string | null;
  agreementId: string | null;
  threadId: string | null;
}): { key: string; href: string } {
  if (row.jobId !== null) return { key: row.jobId, href: `/engagements/${row.jobId}` };
  const key = row.agreementId ?? "";
  return {
    key,
    href: row.threadId === null ? CANDIDATE_DECISIONS_HREF : `/conversations/${row.threadId}`,
  };
}

/** The rows paired with their seat door, resolved once per render. */
function withSeatDoors<T extends Parameters<typeof seatDoor>[0]>(
  rows: readonly T[],
): { row: T; seat: ReturnType<typeof seatDoor> }[] {
  return rows.map((row) => ({ row, seat: seatDoor(row) }));
}

/**
 * Secondary engagement board groups active records by the schema-derived
 * `JOURNEY_STAGE_ORDER`. Cards show company, job, next actor, next action, and
 * update time, and open the engagement ledger.
 *
 * Terminal candidacies live in a collapsed ended lane below active stages.
 * Their chips use candidacy status rather than journey-stage vocabulary. Omit
 * the entire lane when empty.
 */
function EngagementBoardZone({
  engagements,
  ended,
  timeZone,
}: {
  engagements: readonly Engagement[];
  ended: readonly EndedEngagement[];
  timeZone: string | null;
}) {
  const { t, i18n } = useTranslation("engagements");
  const stageLabels = journeyStageLabels(t);
  const actorLabels = nextActorLabels(t);
  // Format all stored and terminal timestamps in one effective zone and locale.
  const deviceTimeZone = useDeviceTimeZone();
  const effectiveTimeZone = timeZone ?? deviceTimeZone;
  const dateTimeLabel = (value: string | Date) =>
    formatZonedDateTime(new Date(value), effectiveTimeZone, i18n.language);
  return (
    <section aria-label={t("board.heading")} data-testid="home-board">
      <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="m-0 font-bold text-fg text-title">{t("board.heading")}</h2>
        <span className="text-fg-faint text-sub" data-testid="home-board-count">
          {t("board.count", { engagementCount: String(engagements.length) })}
        </span>
      </div>
      {engagements.length === 0 ? (
        <EmptyState
          title={t("board.emptyTitle")}
          description={t("board.emptyNote")}
          action={
            <Link to="/search" className={LINK_CLASSES} data-testid="home-board-empty-search-link">
              {t("board.emptyAction")}
            </Link>
          }
          data-testid="home-board-empty"
        />
      ) : (
        JOURNEY_STAGE_ORDER.map((stage) => {
          const stageEngagements = engagements.filter((engagement) => engagement.stage === stage);
          if (stageEngagements.length === 0) return null;
          const cards = withSeatDoors(stageEngagements).map(({ row, seat }) => ({
            engagement: row,
            seat,
            offer: offerGuidance(t, row.candidacyState),
          }));
          const heading =
            stage === "awaiting" && cards.some(({ offer }) => offer !== null)
              ? t("offer.group")
              : stageLabels[stage];
          return (
            <section
              key={stage}
              aria-label={heading}
              className="mb-5"
              data-testid={`home-stage-${stage}`}
            >
              <h3 className="m-0 mb-2 flex items-baseline gap-2 font-semibold text-fg text-meta">
                {heading}
                <span
                  className="font-normal text-fg-faint text-sub"
                  data-testid={`home-stage-count-${stage}`}
                >
                  {t("board.groupCount", { stageCount: String(stageEngagements.length) })}
                </span>
              </h3>
              <div className="flex flex-col gap-3">
                {cards.map(({ engagement, seat, offer }) => (
                  <Link
                    key={seat.key}
                    to={seat.href}
                    className={cn(CARD_LINK_CLASSES, "rounded-card", FOCUS_RING)}
                    data-testid={`home-engagement-${seat.key}`}
                  >
                    <Card className="hover:bg-surface-2">
                      <CardTitle as="h4">{engagement.companyName}</CardTitle>
                      {engagement.jobTitle !== null ? (
                        <CardMeta className="mt-0.5">{engagement.jobTitle}</CardMeta>
                      ) : engagement.jobId === null ? (
                        // The seat is the agreed terms, not a job (ADR-0229):
                        // the word stands where the title would (D-061).
                        <CardMeta
                          className="mt-0.5"
                          data-testid={`home-engagement-agreed-terms-${seat.key}`}
                        >
                          {t("messages:thread.topicAgreedTerms")}
                        </CardMeta>
                      ) : null}
                      <p className="m-0 mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sub">
                        <span
                          className={
                            engagement.nextActor === "you"
                              ? "font-semibold text-fg"
                              : "text-fg-muted"
                          }
                          data-testid={`home-engagement-next-${seat.key}`}
                        >
                          {offer?.title ??
                            t("board.next", { actor: actorLabels[engagement.nextActor] })}
                        </span>
                        <span className="text-fg-faint">
                          {t("board.updated", { date: dateTimeLabel(engagement.latestEventAt) })}
                        </span>
                      </p>
                      <p
                        className="m-0 mt-1 text-fg-muted text-sub"
                        data-testid={`home-engagement-nextwhat-${seat.key}`}
                      >
                        {offer?.text ??
                          nextWhatLabel(t, {
                            via: engagement.via,
                            stage: engagement.stage,
                            nextActor: engagement.nextActor,
                            // The same rule the engagement page applies to its
                            // slot: the completed interview's open half says
                            // "answer whether to continue" on either seat.
                            awaitingOwnResult: engagement.hasPendingResultInput,
                            cancelledInterview: engagement.hasCancelledInterview,
                          })}
                      </p>
                    </Card>
                  </Link>
                ))}
              </div>
            </section>
          );
        })
      )}
      {ended.length > 0 ? (
        <Disclosure className="mt-2" data-testid="home-board-ended">
          <DisclosureTrigger className="rounded-input font-semibold text-fg-faint text-sub">
            {t("board.ended.heading", { endedCount: String(ended.length) })}
          </DisclosureTrigger>
          <DisclosureContent className="mt-2 flex flex-col gap-2">
            {withSeatDoors(ended).map(({ row: endedEngagement, seat }) => (
              <Link
                // One job can have two ended records: a withdrawal, then the
                // company's pass on the interest shown again.
                key={`${seat.key}:${endedEngagement.endedAt.getTime()}`}
                to={seat.href}
                className={cn(CARD_LINK_CLASSES, "rounded-card", FOCUS_RING)}
                data-testid={`home-ended-${seat.key}`}
              >
                <Card className="hover:bg-surface-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <CardTitle as="h4">{endedEngagement.companyName}</CardTitle>
                    <StateChip
                      state={endedEngagement.endState}
                      data-testid={`home-ended-state-${seat.key}`}
                    />
                  </div>
                  {endedEngagement.jobTitle !== null ? (
                    <CardMeta className="mt-0.5">{endedEngagement.jobTitle}</CardMeta>
                  ) : endedEngagement.jobId === null ? (
                    <CardMeta
                      className="mt-0.5"
                      data-testid={`home-ended-agreed-terms-${seat.key}`}
                    >
                      {t("messages:thread.topicAgreedTerms")}
                    </CardMeta>
                  ) : null}
                  <p className="m-0 mt-1 text-fg-faint text-sub">
                    {dateTimeLabel(endedEngagement.endedAt)}
                  </p>
                </Card>
              </Link>
            ))}
          </DisclosureContent>
        </Disclosure>
      ) : null}
    </section>
  );
}

/**
 * The clock's re-read of this page, cut off before the server's answer,
 * leaves the page as it is (D-295): the answer is the data the router
 * already holds. Every other failed read is thrown on as it came.
 */
export async function clientLoader({ request, serverLoader }: Route.ClientLoaderArgs) {
  return keepThroughTimedReread(["routes/home"], request, serverLoader);
}

export default function Home({ loaderData }: Route.ComponentProps) {
  // Navigation labels use explicit `shell:` keys, so the home-bound translator is safe.
  const { t } = useTranslation("home");
  const labels = navigationLabels(t);
  if (loaderData.view === "candidate") {
    const {
      shell,
      top,
      engagements,
      endedEngagements,
      factSourceNames,
      hasProfileMaterial,
      hasDesiredLocations,
      hasWorkEntry,
      hasSummaryDraft,
      mobility,
      intentOff,
      marketJobCount,
      availabilitySlots,
      timeZone,
      leadTime,
      materialAnswer,
      mutualOpensByOrganization,
      interestPreviews,
    } = loaderData;
    return (
      <AppShell
        // The loader redirects incomplete onboarding, so this branch is always complete.
        identity={{
          realm: "candidate",
          name: shell.name,
          email: shell.email,
          onboarded: shell.onboarded,
          avatarUrl: shell.avatarUrl,
        }}
      >
        <main className="mx-auto w-full max-w-shell p-6" data-testid="home-candidate">
          {/* Two zones side by side, so the canvas is the whole frame. */}
          <div className="mx-auto w-full max-w-shell space-y-5">
            <h1 tabIndex={-1} className="sr-only outline-none">
              {labels.candidate.home}
            </h1>
            <CandidateStatusStrip
              mobility={mobility}
              intentOff={intentOff}
              marketJobCount={marketJobCount}
            />
            {/* Candidate decisions lead; progress becomes a bounded secondary column at `lg`. */}
            <div
              className="grid grid-cols-1 items-start gap-6 min-[1001px]:grid-cols-(--home-cols)"
              style={{ "--home-cols": "minmax(560px,1fr) minmax(0,420px)" } as CSSProperties}
            >
              <CandidateDecisionsZone
                top={top}
                factSourceNames={factSourceNames}
                hasProfileMaterial={hasProfileMaterial}
                hasDesiredLocations={hasDesiredLocations}
                hasWorkEntry={hasWorkEntry}
                hasSummaryDraft={hasSummaryDraft}
                availabilitySlots={availabilitySlots}
                timeZone={timeZone}
                leadTime={leadTime}
                materialAnswer={materialAnswer ?? undefined}
                mutualOpensByOrganization={mutualOpensByOrganization ?? undefined}
                interestPreviews={interestPreviews ?? undefined}
              />
              <EngagementBoardZone
                engagements={engagements}
                ended={endedEngagements}
                timeZone={timeZone}
              />
            </div>
          </div>
        </main>
      </AppShell>
    );
  }
  return <Landing loaderData={loaderData} />;
}

function Landing({
  loaderData,
}: {
  loaderData: Extract<Route.ComponentProps["loaderData"], { view: "landing" }>;
}) {
  const { t } = useTranslation("home");
  const entry = usePublicEntry("landing");
  return (
    <EntranceFrame>
      {entry.fragment}
      <div className="w-full" data-testid="home-landing">
        <p className="m-0 text-center text-fg-muted text-sub">{t("landing.lead")}</p>
        <div className="mt-5 flex w-full flex-col gap-2">
          <Link
            to="/signin"
            {...entry.link("candidateLogin")}
            data-testid="home-signin-candidate"
            className={cn(
              "coarse-hit-target inline-flex items-center justify-center rounded-input border border-wire-solid bg-wire-solid px-4 py-2.5 text-meta text-wire-on-solid no-underline",
              FOCUS_RING,
            )}
          >
            {t("landing.signInCandidate")}
          </Link>
          <p className="m-0 text-center text-fg-faint text-sub">
            {t("landing.firstTime")}{" "}
            <Link
              to="/signin?intent=register"
              {...entry.link("candidateSignup")}
              data-testid="home-create-agent"
              className={cn("text-wire-text underline underline-offset-2", FOCUS_RING)}
            >
              {t("landing.createAgent")}
            </Link>
          </p>
          <Link
            to="/org/signin"
            {...entry.link("employerLogin")}
            data-testid="home-signin-staff"
            className={cn(
              "coarse-hit-target mt-1 inline-flex items-center justify-center rounded-input border border-border bg-surface px-4 py-2.5 text-fg text-meta no-underline hover:bg-ink-tint",
              FOCUS_RING,
            )}
          >
            {t("landing.signInStaff")}
          </Link>
        </div>
        {loaderData.marketingSiteUrl === null ? null : (
          <p className="mt-6 text-center">
            <a
              href={loaderData.marketingSiteUrl}
              {...entry.link("about")}
              data-testid="home-about-site"
              className={cn(
                "wrap-anywhere coarse-hit-target inline-flex items-center text-fg-muted text-meta underline underline-offset-2 hover:text-fg",
                FOCUS_RING,
              )}
            >
              {t("landing.aboutSite", { host: new URL(loaderData.marketingSiteUrl).host })}
            </a>
          </p>
        )}
        <OperatorHelp />
      </div>
    </EntranceFrame>
  );
}

/**
 * The staff home's content without its shell, so a route that sits
 * inside the staff shell layout can draw the same home. It carries the job
 * reference any decision card's job ref-chip opens — the
 * list-side host, like the room's and the queue's — plus the calendar and
 * chat hosts.
 */
export function StaffHomeContent(data: StaffHomeData) {
  const { shell, top, advanceVerdicts, board, weekConsidered, dayOneHref } = data;
  // Navigation labels use explicit `shell:` keys, so the home-bound translator is safe.
  const { t } = useTranslation("home");
  const labels = navigationLabels(t);
  return (
    <JobReferenceListHost>
      <DecisionCalendarHost>
        <DecisionChatHost>
          <main className="mx-auto w-full max-w-shell p-6" data-testid="home-staff">
            {/* Two zones side by side, so the canvas is the whole frame. */}
            <div className="mx-auto w-full max-w-shell space-y-5">
              <h1 tabIndex={-1} className="sr-only outline-none">
                {labels.staff.home}
              </h1>
              {shell.isEvaluator ? (
                <EvaluatorStatusStrip />
              ) : board !== null ? (
                <StaffStatusStrip
                  board={board}
                  weekConsidered={weekConsidered}
                  dayOneHref={dayOneHref}
                  moduleLine={webFragmentData(homeStatusStripPoint, data)}
                />
              ) : null}
              {/* Staff decisions lead; the job board becomes a bounded secondary column at `lg`. */}
              <div
                className="grid grid-cols-1 items-start gap-6 min-[1001px]:grid-cols-(--home-cols)"
                style={
                  {
                    "--home-cols":
                      board !== null ? "minmax(560px,1fr) minmax(340px,420px)" : "minmax(0,1fr)",
                  } as CSSProperties
                }
              >
                <StaffDecisionsZone
                  top={top}
                  total={shell.decisionCount}
                  advanceVerdicts={advanceVerdicts}
                  matchingPaused={shell.matchingPaused}
                />
                {board !== null ? <JobBoardZone board={board} /> : null}
              </div>
            </div>
          </main>
        </DecisionChatHost>
      </DecisionCalendarHost>
    </JobReferenceListHost>
  );
}

/**
 * `?panel=` open/walk/close moves re-run no loader (home mounts
 * the selection layer), and a `?settings=`-only move does
 * not either — composed in the `/decisions` order so the
 * ack-refresh latch's identical-URL pass keeps its deferral.
 */
export const shouldRevalidate: ShouldRevalidateFunction = (args) => {
  const selectionVerdict = shouldRevalidateIgnoringSelection(args);
  if (selectionVerdict === false) return false;
  const isSettingsOnlyMove =
    args.formMethod === undefined &&
    args.currentUrl.href !== args.nextUrl.href &&
    isSettingsOnlyChange(args.currentUrl, args.nextUrl);
  if (isSettingsOnlyMove) {
    return false;
  }
  return selectionVerdict;
};
