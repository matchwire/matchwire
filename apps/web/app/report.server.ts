import {
  CANDIDATE_OR_ENGINE_VIEWER,
  countPublishedJobsInFrame,
  enabledConditionRules,
  getCandidateProfile,
  getCandidateReport,
  getDb,
  getJobPostingsByIds,
  getPersonTimeZone,
} from "@matchwire/db";
import {
  type CandidateProfile,
  type CandidateReport,
  frameFromProfile,
  candidateProfileMatchReadiness,
  deriveMatchingLens,
  type FrameProfileInput,
  type JobFrameCount,
  relaxFrame,
  REPORT_WINDOWS,
  type ReportWindow,
} from "@matchwire/schema";
import { matchingPauseExclusion } from "./matching-pause.server";

/**
 * The `/reports` loader seam. The market read means "now" and is deliberately WINDOW-FREE:
 * `countPublishedJobsInFrame` takes no window argument at the type level, making market invariance structural
 * (and pinned behaviorally by the integration test). Everything windowed comes from one `getCandidateReport` read
 * to keep the window consistent.
 * The page reads no requests: the report's "one from this period" is chosen from the period's events alone.
 * The seam reads one thing of an edition's: whether an organization accepts new relationships now, which the
 * market count asks. What a module says beside the market is its fragment's `load`, which the route's loader
 * asks at the point `reports.market-aside` with the floors below.
 */

/** Market as of today: count plus the frame's per-currency salary floors for the comparison subtitle. */
export interface ReportMarket {
  count: JobFrameCount;
  /**
   * The candidate's own salary lower bounds by currency (display only): the
   * band tiles' subtitle, and what the route's loader hands a module's
   * fragment beside the market as its `load` argument.
   */
  salaryMinByCurrency: Record<string, number>;
  /** The currencies whose count is not bounded by `salaryMinByCurrency` ({@link MarketJobCount}). */
  loweredCurrencies: string[];
}

/** The market count, and the currencies in which a live relaxation accepts less than the saved lower bound. */
export interface MarketJobCount extends JobFrameCount {
  loweredCurrencies: string[];
}

export interface ReportPageData {
  window: ReportWindow;
  timeZone: string;
  /** null = no readable profile (fail closed — the section hides). */
  market: ReportMarket | null;
  /** null = person unknown (the read model's one answer). */
  report: CandidateReport | null;
  /** Display names for event/highlight jobs, resolved via the disclosed path. */
  jobTitles: Record<string, string>;
  /** Whether the shared assessment projection has any profile evidence. */
  hasProfileMaterial: boolean;
}

/**
 * The person the market count is about: their id (the private conditions are
 * theirs) and the saved profile the frame and the lens derive from. A stored
 * `CandidateProfile` passes as `resume` unchanged.
 */
export interface MarketPerson {
  personId: string;
  resume: FrameProfileInput & Pick<CandidateProfile, "mobility" | "sideJobDesire">;
}

/**
 * The published jobs matching can draw from for this person, as of now: the
 * saved conditions' frame, loosened by the person's live relaxations inside
 * their scopes as the scan loosens it, then narrowed by the person's own two
 * arms (ADR-0241) — the side-job lens when the intent axes derive
 * `side_job_only` (`deriveMatchingLens`, the agent's own read), and always
 * the person's live `reject` rules — and without the jobs of organizations
 * that do not accept new relationships now. The ONE derivation behind `/reports`'
 * market tiles and the candidate home's status row: both loaders call this,
 * so the two faces cannot count the same frame two ways. A person whose
 * lens is `null` (outside matching) is the callers' gate, not this read's:
 * it answers the loosened frame minus the rejects, which neither face draws.
 * Window-free by construction (see the module note).
 */
export async function countMarketJobsNow(
  db: Parameters<typeof countPublishedJobsInFrame>[0],
  person: MarketPerson,
): Promise<MarketJobCount> {
  const lens = deriveMatchingLens(person.resume);
  const frame = frameFromProfile(person.resume);
  const relaxRules = await enabledConditionRules(db, person.personId);
  const count = await countPublishedJobsInFrame(db, frame, {
    ...(lens === "side_job_only" ? { sideJobAcceptedOnly: true } : {}),
    relaxRules,
    rejectFor: { personId: person.personId },
    ...matchingPauseExclusion(),
  });
  const loweredCurrencies = frame.salaryRows
    .filter((row) =>
      relaxRules.some((rule) =>
        relaxFrame(frame, rule).salaryRows.some(
          (relaxed) => relaxed.currency === row.currency && relaxed.min < row.min,
        ),
      ),
    )
    .map((row) => row.currency);
  return { ...count, loweredCurrencies };
}

/** `?window=` allowlist — anything else falls back to the default `m1`. */
export function resolveReportWindow(param: string | null): ReportWindow {
  return (REPORT_WINDOWS as readonly string[]).includes(param ?? "")
    ? (param as ReportWindow)
    : "m1";
}

export async function loadReportPage(
  personId: string,
  window: ReportWindow,
): Promise<ReportPageData> {
  const db = getDb();
  const [profile, timeZone] = await Promise.all([
    getCandidateProfile(db, personId),
    getPersonTimeZone(db, personId),
  ]);
  const zone = timeZone ?? "UTC";

  const frame = profile === null ? null : frameFromProfile(profile.resume);
  const [marketJobs, report] = await Promise.all([
    // Market means "now", so this call deliberately has no window argument.
    profile === null
      ? Promise.resolve(null)
      : countMarketJobsNow(db, { personId, resume: profile.resume }),
    getCandidateReport(db, { personId, window, timeZone: zone }),
  ]);

  // Resolve the events' + highlight's job display names UI-side through the bounded, fail-closed
  // keyed fetch (ADR-0100 shape) — one call for both consumers.
  const jobIds = [
    ...new Set(
      [
        ...(report?.events.items.map((item) => item.jobId) ?? []),
        ...(report?.highlight === null || report === null ? [] : [report.highlight.jobId]),
      ].filter((id): id is string => id !== null),
    ),
  ];
  const postings =
    jobIds.length === 0
      ? []
      : await getJobPostingsByIds(db, null, CANDIDATE_OR_ENGINE_VIEWER, jobIds);
  const jobTitles = Object.fromEntries(
    postings.map((posting) => [posting.jobId, posting.posting.title]),
  );

  const salaryMinByCurrency = Object.fromEntries(
    (frame?.salaryRows ?? []).map((row) => [row.currency, row.min]),
  );

  let market: ReportMarket | null = null;
  if (marketJobs !== null) {
    const { loweredCurrencies, ...count } = marketJobs;
    market = { count, salaryMinByCurrency, loweredCurrencies };
  }

  return {
    window,
    timeZone: zone,
    market,
    report,
    jobTitles,
    hasProfileMaterial:
      profile === null ? false : candidateProfileMatchReadiness(profile.resume).ready,
  };
}
