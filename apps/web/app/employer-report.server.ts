import {
  asksForJobs,
  EMPTY_EMPLOYER_ASK_DRAFT_SOURCE,
  type EmployerAskDraftSource,
  eventsForJobs,
  flowForJobs,
  getDb,
  getPersonTimeZone,
  highlightForJobs,
  JOB_POSTING_KEYED_FETCH_MAX_IDS,
  type JobWeekNumbers,
  listJobPostingSelectors,
  marketSnapshotForJobs,
  trendForJobs,
  weekNumbersForJobs,
} from "@matchwire/db";
import type {
  DisclosureContext,
  EmployerAskRule,
  EmployerAsks,
  EmployerFlow,
  EmployerMarketSnapshot,
  EmployerReportEvents,
  EmployerReportHighlight,
  EmployerTrend,
  ReportWindow,
} from "@matchwire/schema";
import { REPORT_WINDOWS } from "@matchwire/schema";
import { employerDayOneHref } from "./employer-day-one.server";

/**
 * The /report loader seam. The market read is now and deliberately WINDOW-FREE (`marketSnapshotForJobs` takes
 * no window argument at the type level); the movement reads and ask read share ONE `[windowStart, today]` cut
 * (window-consistent: same `deriveReportBuckets` derivation and same timeZone).
 *
 * The job filter is only a filter: `?job=` is an initial value, unknown/unpublished ids are dropped, and an
 * empty result coerces to ALL published postings (0 selection does not exist, server-side too). Reading the
 * report writes nothing — no impressions; this surface's own write is the ask response (`respondToAsk`, in
 * the route's action). An intent a module adds is the route's action's to ask of the module's bundle, and
 * what a module's fragment loads is the route's loader's to spread in: nothing of either passes through here.
 */

/**
 * The single draft-provider seam for this surface: the loader's ask read and the action's rework-path derivation
 * both go through this constant, so they cannot diverge. Replacing the provider here upgrades
 * both at once; the current provider is always empty and fact-only.
 */
const employerAskDraftSource: EmployerAskDraftSource = EMPTY_EMPLOYER_ASK_DRAFT_SOURCE;

/** One selectable posting (the title-only ADR-0100 selector projection). */
export interface EmployerReportJobOption {
  jobId: string;
  title: string;
}

export interface EmployerReportPageData {
  window: ReportWindow;
  timeZone: string;
  /** Every published posting — the filter's option set (all = default). */
  options: EmployerReportJobOption[];
  /** The coerced selection (⊆ options, never empty while options exist). */
  selectedJobIds: string[];
  market: EmployerMarketSnapshot | null;
  flow: EmployerFlow | null;
  trend: EmployerTrend | null;
  events: EmployerReportEvents | null;
  /** Section 2 “1 case in this period”: null hides the aside for an empty cohort. */
  highlight: EmployerReportHighlight | null;
  /** Section 3 “next action”: derived per read over the same selection and window. */
  asks: EmployerAsks | null;
  /**
   * Present when the organization has NO published posting: the same day-one path as `home.tsx` — describe the company
   * when its profile is empty, otherwise write the first job posting.
   */
  dayOne: { href: "/company" | "/jobs/new" } | null;
}

/** `?w=` allowlist; anything else falls back to the default `m1`. */
export function resolveReportWindow(param: string | null): ReportWindow {
  return (REPORT_WINDOWS as readonly string[]).includes(param ?? "")
    ? (param as ReportWindow)
    : "m1";
}

/**
 * `?job=` (comma-separated) → the coerced selection: intersect with the
 * published option set, dedupe, and fall back to ALL on empty/invalid —
 * a report over zero jobs is structurally impossible while postings exist.
 */
export function resolveJobSelection(param: string | null, optionIds: readonly string[]): string[] {
  const requested = (param ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  const known = new Set(optionIds);
  const selected = [...new Set(requested)].filter((id) => known.has(id));
  return selected.length === 0 ? [...optionIds] : selected;
}

/** The ids in parts of the size that one read of the report takes. */
function inReadableParts(jobIds: readonly string[]): string[][] {
  const parts: string[][] = [];
  for (let from = 0; from < jobIds.length; from += JOB_POSTING_KEYED_FETCH_MAX_IDS) {
    parts.push(jobIds.slice(from, from + JOB_POSTING_KEYED_FETCH_MAX_IDS));
  }
  return parts;
}

/**
 * This week's numbers of the given jobs, by job id, on the report's own week: the staff member's saved time
 * zone, UTC when none is saved.
 */
export async function loadJobWeekNumbers(
  context: DisclosureContext,
  personId: string,
  jobIds: readonly string[],
): Promise<Map<string, Omit<JobWeekNumbers, "jobId">>> {
  const byJob = new Map<string, Omit<JobWeekNumbers, "jobId">>();
  if (jobIds.length === 0) return byJob;
  const db = getDb();
  const timeZone = (await getPersonTimeZone(db, personId)) ?? "UTC";
  const now = new Date();
  for (const part of inReadableParts(jobIds)) {
    const rows = await weekNumbersForJobs(
      db,
      context,
      { side: "staff", personId },
      { jobIds: part, timeZone, now },
    );
    for (const { jobId, ...week } of rows) byJob.set(jobId, week);
  }
  return byJob;
}

/**
 * This week's considered candidates over all the given jobs: the last point of the report's weekly trend, on
 * the same week as {@link loadJobWeekNumbers}. `null` while none of the jobs has a recorded match.
 */
export async function loadWeekConsidered(
  context: DisclosureContext,
  personId: string,
  jobIds: readonly string[],
): Promise<number | null> {
  if (jobIds.length === 0) return null;
  const db = getDb();
  const timeZone = (await getPersonTimeZone(db, personId)) ?? "UTC";
  const now = new Date();
  let considered: number | null = null;
  for (const part of inReadableParts(jobIds)) {
    const { points } = await trendForJobs(
      db,
      context,
      { side: "staff", personId },
      { jobIds: part, window: "m1", timeZone, now },
    );
    const week = points.at(-1);
    if (week !== undefined) considered = (considered ?? 0) + week.count;
  }
  return considered;
}

export async function loadEmployerReportPage(
  context: DisclosureContext,
  personId: string,
  input: { window: ReportWindow; jobParam: string | null },
): Promise<EmployerReportPageData> {
  const db = getDb();
  const [selectors, timeZone] = await Promise.all([
    listJobPostingSelectors(db, context, { side: "staff", personId }, { published: true }),
    getPersonTimeZone(db, personId),
  ]);
  const zone = timeZone ?? "UTC";
  const options = selectors.map((selector) => ({
    jobId: selector.jobId,
    title: selector.title,
  }));

  if (options.length === 0) {
    // Day one: empty company profile → describe the company; completed profile → write the first job posting.
    // This shares home's day-one derivation.
    return {
      window: input.window,
      timeZone: zone,
      options,
      selectedJobIds: [],
      market: null,
      flow: null,
      trend: null,
      events: null,
      highlight: null,
      asks: null,
      dayOne: { href: await employerDayOneHref(context) },
    };
  }

  const selectedJobIds = resolveJobSelection(
    input.jobParam,
    options.map((option) => option.jobId),
  );
  const windowInput = { jobIds: selectedJobIds, window: input.window, timeZone: zone };
  const [market, flow, trend, events, asks] = await Promise.all([
    // Market means "now", so this call deliberately has no window argument.
    marketSnapshotForJobs(db, context, { side: "staff", personId }, selectedJobIds),
    flowForJobs(db, context, { side: "staff", personId }, windowInput),
    trendForJobs(db, context, { side: "staff", personId }, windowInput),
    eventsForJobs(db, context, { side: "staff", personId }, windowInput),
    // Section 3: same selection, same window. The default empty draft provider keeps this fact-only until lane
    // C's core exists.
    asksForJobs(db, context, { side: "staff", personId }, windowInput, employerAskDraftSource),
  ]);

  // "One from this period": the asks' source jobs steer pair selection so the anecdote and ask tell one story.
  // The current ask supply is empty, so the seam is inert; when lane C's supplier arrives it takes
  // effect with no further change (the candidate report.server.ts posture).
  const highlight = await highlightForJobs(
    db,
    context,
    { side: "staff", personId },
    {
      ...windowInput,
      preferJobIds: asks.items.map((item) => item.jobId),
    },
  );

  return {
    window: input.window,
    timeZone: zone,
    options,
    selectedJobIds,
    market,
    flow,
    trend,
    events,
    highlight,
    asks,
    dayOne: null,
  };
}

// ---------------------------------------------------------------------------
// The ask action derives its navigation path server-side; the form never supplies a URL.
// ---------------------------------------------------------------------------

/**
 * The fact rules' catalog-derived input path — the ONLY place a `have` redirect can come from (the
 * form carries rule+jobId, never a URL: no open redirect exists to build). `agent_draft` has no rule-derivable
 * target (its thread rides the draft ref) — see {@link findEmployerAskThreadHref}.
 */
export function employerAskHaveHref(rule: EmployerAskRule, jobId: string): string | null {
  switch (rule) {
    case "tell_unwritten":
    case "interview_criteria_gap":
    case "reply_rate_talking_points":
      return `/jobs/${jobId}/tell`;
    case "interview_rate_slots":
      // The room's PipelineNow rows are one hop from every slot surface; the
      // rule is job-scoped, so no single candidacy room can be derived.
      return `/jobs/${jobId}`;
    case "agent_draft":
    case "decline_pattern_tell":
      // Rework rules answer only `viewed` — `have` has no destination here.
      return null;
  }
}

/**
 * The rework path, server-derived: re-derive the CURRENT asks over the request's own URL state and
 * find the entry — the thread id comes from the catalog evaluation, never from the form. Called BEFORE the
 * `viewed` save (the save would suppress the very entry being followed). `null` = the entry no longer stands
 * (stale form, empty provider) — the action then simply saves and stays.
 */
export async function findEmployerAskThreadHref(
  context: DisclosureContext,
  personId: string,
  input: {
    window: ReportWindow;
    jobParam: string | null;
    jobId: string;
    rule: EmployerAskRule;
    refKey: string;
  },
): Promise<string | null> {
  const db = getDb();
  const [selectors, timeZone] = await Promise.all([
    listJobPostingSelectors(db, context, { side: "staff", personId }, { published: true }),
    getPersonTimeZone(db, personId),
  ]);
  const optionIds = selectors.map((selector) => selector.jobId);
  if (optionIds.length === 0) return null;
  const selectedJobIds = resolveJobSelection(input.jobParam, optionIds);
  const asks = await asksForJobs(
    db,
    context,
    { side: "staff", personId },
    { jobIds: selectedJobIds, window: input.window, timeZone: timeZone ?? "UTC" },
    // The SAME provider seam as the loader — loader and action cannot diverge.
    employerAskDraftSource,
  );
  const entry = asks.items.find(
    (item) =>
      item.jobId === input.jobId && item.rule === input.rule && item.refKey === input.refKey,
  );
  return entry !== undefined && entry.input.kind === "thread"
    ? `/messages/${entry.input.threadId}`
    : null;
}
